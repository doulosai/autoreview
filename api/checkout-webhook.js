/**
 * Dwellia — VRBO Auto-Review Webhook
 * 
 * Receives Hospitable checkout webhooks, filters for VRBO bookings,
 * generates a review draft via Claude, and texts the owner.
 * 
 * Hospitable payload shape (v2):
 *   event.action       — e.g. "reservation.checkout"
 *   event.data         — the reservation object
 *   event.data.platform — e.g. "homeaway" for VRBO
 */

import { generateReviewDraft } from '../lib/review-generator.js';
import { getReservationTranscript } from '../lib/hospitable-client.js';
import { sendOwnerSMS } from '../lib/sms-sender.js';
import { verifyHospitableSignature } from '../lib/webhook-auth.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const isValid = verifyHospitableSignature(req);
  if (!isValid) {
    console.error('Invalid webhook signature — rejected');
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const event = req.body;
  const action = event?.action;
  const data   = event?.data;

  console.log('Hospitable action:', action);
  console.log('FULL PAYLOAD:', JSON.stringify(event, null, 2));

  // Only process checkout events
  // Hospitable v2 uses "reservation.checkout" as the action
  if (!action?.includes('checkout')) {
    return res.status(200).json({ message: `Action "${action}" is not a checkout — skipping` });
  }

  if (!data) {
    return res.status(400).json({ error: 'No data in payload' });
  }

  // Only process VRBO bookings (Hospitable uses "homeaway" for VRBO)
  const platform = (data.platform || '').toLowerCase();
  const isVRBO   = platform === 'homeaway';

  if (!isVRBO) {
    console.log(`Platform "${data.platform}" is not VRBO — skipping`);
    return res.status(200).json({ message: `Platform "${data.platform}" is not VRBO — skipping` });
  }

  console.log(`VRBO checkout detected — guest: ${data.guest?.first_name} ${data.guest?.last_name}`);

  // Extract guest info from Hospitable v2 payload shape
  // Names come from the unauthenticated webhook body and end up in the owner
  // SMS and the review prompt, so only a short single-line plain name is kept.
  const firstName = toPlainName(data.guest?.first_name || data.sender?.first_name);
  const lastName  = toPlainName(data.guest?.last_name  || data.sender?.last_name);
  const guestInfo = {
    firstName:    firstName || 'Guest',
    lastName,
    fullName:     toPlainName(data.guest?.full_name || data.sender?.full_name) ||
                  toPlainName(`${firstName} ${lastName}`) || 'Guest',
    propertyName: toPlainName(data.property?.public_name || data.property?.name ||
                  data.listing?.name) || 'the property',
    checkIn:      data.reservation?.check_in  || data.check_in,
    checkOut:     data.reservation?.check_out || data.check_out,
  };

  // Fetch guest conversation for personalization
  const reservationId = data.reservation?.id;
  const transcript = await getReservationTranscript(reservationId);
  if (transcript) {
    console.log('Fetched conversation transcript for personalization');
  } else {
    console.log('No transcript available — generating generic review');
  }

  // Generate review draft via Claude
  let reviewDraft;
  try {
    reviewDraft = await generateReviewDraft(guestInfo, transcript);
  } catch (err) {
    console.error('Failed to generate review draft:', err);
    return res.status(500).json({ error: 'Review generation failed' });
  }

  const vrboReviewDashboardUrl = 'https://www.vrbo.com/supply/reviews/post-stay-reviews';
  const smsBody = buildSMSMessage(guestInfo, reviewDraft, vrboReviewDashboardUrl);

  try {
    await sendOwnerSMS(smsBody);
    console.log('SMS sent to owner successfully');
  } catch (err) {
    console.error('Failed to send SMS:', err);
    return res.status(200).json({
      message: 'Review generated but SMS failed — check logs',
      reviewDraft
    });
  }

  return res.status(200).json({
    message: 'Success — review draft generated and owner notified',
    guestName: guestInfo.fullName,
    property:  guestInfo.propertyName
  });
}

const NAME_MAX_LENGTH = 80;
const LINE_BREAK      = /[\n\v\f\r\u0085\u2028\u2029]/;
const DISALLOWED_CHAR = /[^\p{L}\p{M}\p{N} '’.,&()-]/gu;
const LINK_LIKE       = /[\p{L}\p{N}]\.[\p{L}\p{N}]{2,}/u;

function toPlainName(value) {
  if (typeof value !== 'string') return '';
  const firstLine = value.split(LINE_BREAK)[0];
  // Strip characters before looking for links, so removed characters cannot
  // hide a domain that only forms once they are gone.
  const words = firstLine
    .replace(/\s+/g, ' ')
    .replace(DISALLOWED_CHAR, '')
    .split(/\s+/)
    .filter(word => word && !LINK_LIKE.test(word));
  return words.join(' ').slice(0, NAME_MAX_LENGTH).trim();
}

function buildSMSMessage(guestInfo, reviewDraft, vrboUrl) {
  return [
    `📋 VRBO Review — ${guestInfo.fullName} just checked out of ${guestInfo.propertyName}`,
    ``,
    `Here's your draft:`,
    `---`,
    reviewDraft,
    `---`,
    ``,
    `Submit it here 👉 ${vrboUrl}`,
    ``,
    `(Copy the draft above, paste it in, done.)`
  ].join('\n');
}
