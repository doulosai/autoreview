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
import { readVerifiedHospitableEvent } from '../lib/webhook-auth.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NAME_LENGTH = 80;
// Quo/OpenPhone rejects message content longer than this.
const MAX_SMS_LENGTH = 1600;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const event = await readVerifiedHospitableEvent(req);
  if (!event) {
    console.error('Invalid webhook signature — rejected');
    return res.status(401).json({ error: 'Unauthorized' });
  }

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
  const guestInfo = {
    firstName:    capName(data.guest?.first_name  || data.sender?.first_name || 'Guest'),
    lastName:     capName(data.guest?.last_name   || data.sender?.last_name  || ''),
    fullName:     capName(data.guest?.full_name   || data.sender?.full_name  || 
                  `${data.guest?.first_name || ''} ${data.guest?.last_name || ''}`.trim()),
    propertyName: capName(data.property?.public_name || data.property?.name || 
                  data.listing?.name || 'the property'),
    checkIn:      data.reservation?.check_in  || data.check_in,
    checkOut:     data.reservation?.check_out || data.check_out,
  };

  // Fetch guest conversation for personalization
  const reservationId = data.reservation?.id;
  let transcript = null;
  if (typeof reservationId === 'string' && UUID_RE.test(reservationId)) {
    transcript = await getReservationTranscript(reservationId);
  } else if (reservationId) {
    console.warn('Reservation id is not a UUID — skipping message fetch');
  }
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
      message: 'Review generated but SMS failed — check logs'
    });
  }

  return res.status(200).json({
    message: 'Success — review draft generated and owner notified',
    guestName: guestInfo.fullName,
    property:  guestInfo.propertyName
  });
}

function capName(value) {
  const str = String(value);
  return str.length > MAX_NAME_LENGTH ? `${str.slice(0, MAX_NAME_LENGTH - 1)}…` : str;
}

function buildSMSMessage(guestInfo, reviewDraft, vrboUrl) {
  const build = (draft) => [
    `📋 VRBO Review — ${guestInfo.fullName} just checked out of ${guestInfo.propertyName}`,
    ``,
    `Here's your draft:`,
    `---`,
    draft,
    `---`,
    ``,
    `Submit it here 👉 ${vrboUrl}`,
    ``,
    `(Copy the draft above, paste it in, done.)`
  ].join('\n');

  const overflow = build(reviewDraft).length - MAX_SMS_LENGTH;
  if (overflow <= 0) return build(reviewDraft);
  return build(`${reviewDraft.slice(0, Math.max(0, reviewDraft.length - overflow - 1))}…`);
}
