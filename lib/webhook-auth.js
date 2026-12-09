/**
 * webhook-auth.js
 * 
 * Hospitable signs the raw POST body with HMAC-SHA256 using the webhook
 * secret and sends the hex digest in the `Signature` header.
 * 
 * Required env var: HOSPITABLE_WEBHOOK_SECRET
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Read the raw request body, verify its signature, and parse it.
 * The returned event is the only payload callers may act on; req.body,
 * the query string, and other headers are not covered by the signature.
 * @returns {Promise<object|null>} — the verified event, or null if unverified
 */
export async function readVerifiedHospitableEvent(req) {
  const secret = process.env.HOSPITABLE_WEBHOOK_SECRET;
  if (!secret) {
    console.error('HOSPITABLE_WEBHOOK_SECRET not set — rejecting webhook');
    return null;
  }

  const signature = req.headers?.['signature'];
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature.trim())) {
    return null;
  }

  let raw;
  try {
    raw = await readRawBody(req);
  } catch (err) {
    console.error('Failed to read webhook body:', err.message);
    return null;
  }

  const expected = createHmac('sha256', secret).update(raw).digest();
  const provided = Buffer.from(signature.trim(), 'hex');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return null;
  }

  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
}

async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error('Webhook body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}
