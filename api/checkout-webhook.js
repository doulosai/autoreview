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

import { assertSafeReview, generateReviewDraft, plainName } from '../lib/review-generator.js';
import { getReservationTranscript } from '../lib/hospitable-client.js';
import { sendOwnerSMS } from '../lib/sms-sender.js';
import { authenticateHospitableWebhook } from '../lib/webhook-auth.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const rawBody = await authenticateHospitableWebhook(req);
  if (!rawBody) {
    console.error('Invalid webhook signature — rejected');
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // Parse the authenticated bytes, never req.body: a parsed body is not
  // what the signature covers.
  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON body' });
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
  const firstName = plainName(data.guest?.first_name) || plainName(data.sender?.first_name) || 'Guest';
  const lastName  = plainName(data.guest?.last_name)  || plainName(data.sender?.last_name)  || '';
  const guestInfo = {
    firstName,
    lastName,
    fullName:     plainName(data.guest?.full_name) || plainName(data.sender?.full_name) ||
                  plainName(`${plainName(data.guest?.first_name)} ${plainName(data.guest?.last_name)}`) ||
                  firstName,
    propertyName: plainName(data.property?.public_name) || plainName(data.property?.name) ||
                  plainName(data.listing?.name) || 'the property',
    checkIn:      data.reservation?.check_in  || data.check_in,
    checkOut:     data.reservation?.check_out || data.check_out,
  };

  // Fetch guest conversation for personalization
  // Only a well-formed Hospitable reservation UUID is looked up, so a forged
  // payload cannot point the transcript fetch at another path or reservation format.
  const reservationId = data.reservation?.id;
  let transcript = null;
  if (typeof reservationId === 'string' && UUID_RE.test(reservationId)) {
    transcript = await getReservationTranscript(reservationId);
  } else {
    console.warn('[checkout-webhook] reservation id is not a UUID; skipping transcript fetch');
  }
  if (transcript) {
    console.log('Fetched conversation transcript for personalization');
  } else {
    console.log('No transcript available — generating generic review');
  }

  // Generate review draft via Claude
  let reviewDraft;
  try {
    reviewDraft = assertSafeReview(await generateReviewDraft(guestInfo, transcript));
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
