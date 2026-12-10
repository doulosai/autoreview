/**
 * sms-sender.js
 * 
 * Sends SMS via Quo API from the business number to the owner.
 * 
 * Required env vars:
 *   QUO_API_KEY         — from Quo workspace settings
 *   QUO_FROM            — Quo sending number, E.164 format
 *   QUO_PHONE_NUMBER_ID — Quo phone resource id for QUO_FROM
 *   OWNER_PHONE         — number that receives the texts, E.164 format
 */

const QUO_API_BASE = 'https://api.openphone.com/v1';

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} env var not set`);
  return value;
}

export async function sendOwnerSMS(body) {
  const apiKey        = requireEnv('QUO_API_KEY');
  const fromNumber    = requireEnv('QUO_FROM');
  const phoneNumberId = requireEnv('QUO_PHONE_NUMBER_ID');
  const toNumber      = requireEnv('OWNER_PHONE');

  const response = await fetch(`${QUO_API_BASE}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': apiKey,
    },
    body: JSON.stringify({
      content: body,
      from: fromNumber,
      phoneNumberId,
      to: [toNumber],
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Quo SMS failed (${response.status}): ${error}`);
  }

  console.log('SMS sent via Quo to owner');
  return await response.json();
}
