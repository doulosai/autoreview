/**
 * webhook-auth.js
 *
 * Authenticates Hospitable webhooks. Hospitable sends a `Signature` header
 * holding the hex HMAC-SHA256 of the exact raw request body, keyed by the
 * webhook secret (HOSPITABLE_WEBHOOK_SECRET).
 *
 * The secret may be left unset only in local development
 * (NODE_ENV=development, VERCEL_ENV unset or "development"); everywhere else
 * a missing secret rejects every request.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_BODY_BYTES = 1024 * 1024;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

function isLocalDevelopment() {
  const vercelEnv = process.env.VERCEL_ENV;
  return process.env.NODE_ENV === 'development' &&
    (vercelEnv === undefined || vercelEnv === '' || vercelEnv === 'development');
}

function readRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody);
  if (typeof req.rawBody === 'string') return Promise.resolve(Buffer.from(req.rawBody, 'utf8'));
  if (typeof req.on !== 'function') return Promise.resolve(null);

  // Read the stream rather than req.body: the signature covers these bytes,
  // and a parsed-then-reserialized body would not match them.
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) return finish(null);
      chunks.push(buf);
    });
    req.on('end', () => finish(Buffer.concat(chunks)));
    req.on('error', () => finish(null));
  });
}

function getSignatureHeader(req) {
  const value = req.headers?.signature;
  return typeof value === 'string' ? value.trim() : null;
}

/**
 * Authenticate a Hospitable webhook request.
 * @returns {Promise<Buffer|null>} the authenticated raw body, or null if the
 *   request must be rejected. Callers must act only on the returned bytes.
 */
export async function authenticateHospitableWebhook(req) {
  const secret = process.env.HOSPITABLE_WEBHOOK_SECRET;

  if (!secret) {
    if (!isLocalDevelopment()) {
      console.error('HOSPITABLE_WEBHOOK_SECRET is not set — rejecting webhook');
      return null;
    }
    console.warn('HOSPITABLE_WEBHOOK_SECRET not set — skipping signature check (local development only)');
    return readRawBody(req);
  }

  const signature = getSignatureHeader(req);
  if (!signature || !HEX_SHA256.test(signature)) return null;

  const rawBody = await readRawBody(req);
  if (!rawBody) return null;

  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const provided = Buffer.from(signature, 'hex');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return null;
  }

  return rawBody;
}

export async function verifyHospitableSignature(req) {
  return (await authenticateHospitableWebhook(req)) !== null;
}
