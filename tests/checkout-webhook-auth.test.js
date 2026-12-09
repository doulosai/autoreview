/**
 * Spec for Hospitable checkout webhook authentication.
 *
 * These tests fail while verifyHospitableSignature accepts every request.
 * They pass once a checkout is processed only after the raw body is
 * authenticated.
 *
 * Hospitable's Signature header is the hex HMAC-SHA256 of the exact raw
 * request body, keyed by the webhook secret, compared in constant time
 * (Hospitable Connect API: hash_hmac('sha256', rawPayload, secret) and
 * hash_equals). Node presents that header as req.headers.signature.
 *
 * This harness invokes the Vercel handler directly. The signed bytes are
 * req.rawBody (Buffer). req.body is the parsed object a body parser would
 * attach. The guest and property fields sent to Anthropic and included in
 * the owner SMS must be the fields from the signed raw body. A parsed body
 * that disagrees with those bytes must not be the payload that is acted on.
 *
 * HOSPITABLE_WEBHOOK_SECRET is required whenever this route can be reached
 * outside local development. Local development is NODE_ENV=development
 * (and VERCEL_ENV=development). Removing the secret skips verification only
 * in that case. When the secret is set, a valid signature is required in
 * every environment.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, test } from 'node:test';

import handler from '../api/checkout-webhook.js';
import { verifyHospitableSignature } from '../lib/webhook-auth.js';

const SECRET = 'placeholder-webhook-secret';
const ENV_KEYS = [
  'HOSPITABLE_WEBHOOK_SECRET',
  'ANTHROPIC_API_KEY',
  'QUO_API_KEY',
  'HOSPITABLE_API',
  'NODE_ENV',
  'VERCEL_ENV',
];

let calls;
let savedEnv;
let savedConsole;
let savedFetch;

function sign(rawBody, secret = SECRET) {
  const bytes = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  return createHmac('sha256', secret).update(bytes).digest('hex');
}

function checkoutEvent({
  fullName,
  propertyName,
  reservationId = 'reservation-placeholder',
  action = 'reservation.checkout',
  platform = 'homeaway',
}) {
  return {
    action,
    data: {
      platform,
      guest: {
        first_name: 'Ada',
        last_name: 'Lovelace',
        full_name: fullName,
      },
      property: { public_name: propertyName },
      reservation: {
        id: reservationId,
        check_in: '2026-05-01',
        check_out: '2026-05-04',
      },
    },
  };
}

function buildReq({ rawBody, body, signature, method = 'POST' }) {
  const bytes = rawBody === undefined
    ? undefined
    : (Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8'));
  const headers = { 'content-type': 'application/json' };
  if (signature !== undefined) headers.signature = signature;
  return {
    method,
    headers,
    body,
    rawBody: bytes,
  };
}

function buildRes() {
  return {
    statusCode: null,
    payload: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
}

function jsonResponse(payload, status = 200) {
  const encoded = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload; },
    async text() { return encoded; },
  };
}

function summarizeCall(url, bodyText) {
  const href = String(url);
  let parsed = null;
  try {
    parsed = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    parsed = null;
  }
  if (href.includes('api.anthropic.com')) {
    return {
      host: 'api.anthropic.com',
      prompt: parsed?.messages?.[0]?.content ?? null,
    };
  }
  if (href.includes('api.openphone.com')) {
    return {
      host: 'api.openphone.com',
      content: parsed?.content ?? null,
    };
  }
  if (href.includes('hospitable.com')) {
    return { host: 'public.api.hospitable.com' };
  }
  return { host: href };
}

function installFetchMock() {
  calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const bodyText = options.body === undefined || options.body === null
      ? ''
      : String(options.body);
    calls.push(summarizeCall(url, bodyText));
    const href = String(url);
    if (href.includes('api.anthropic.com')) {
      return jsonResponse({ content: [{ text: 'Draft review text' }] });
    }
    if (href.includes('api.openphone.com')) {
      return jsonResponse({ data: { id: 'message-placeholder' } });
    }
    if (href.includes('hospitable.com')) {
      return jsonResponse({
        data: [{ sender_type: 'guest', body: 'The pool was warm' }],
      });
    }
    return jsonResponse({ error: 'unexpected outbound url' }, 404);
  };
}

function applyEnv(overrides) {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, overrides);
}

function productionEnv(secret = SECRET) {
  return {
    NODE_ENV: 'production',
    VERCEL_ENV: 'production',
    HOSPITABLE_WEBHOOK_SECRET: secret,
    ANTHROPIC_API_KEY: 'placeholder-anthropic-key',
    QUO_API_KEY: 'placeholder-quo-key',
    HOSPITABLE_API: 'placeholder-hospitable-token',
  };
}

function outboundBlob() {
  return JSON.stringify(calls, null, 2);
}

describe('checkout webhook authentication', { concurrency: false }, () => {
  beforeEach(() => {
    savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
    savedConsole = {
      log: console.log,
      warn: console.warn,
      error: console.error,
    };
    console.log = () => {};
    console.warn = () => {};
    console.error = () => {};
    savedFetch = globalThis.fetch;
    installFetchMock();
    applyEnv(productionEnv());
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
    console.log = savedConsole.log;
    console.warn = savedConsole.warn;
    console.error = savedConsole.error;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('forged VRBO checkout without a signature is rejected before any outbound call', async () => {
    const event = checkoutEvent({
      fullName: 'Unauthenticated Guest http://untrusted.example/phish',
      propertyName: 'Untrusted Property',
    });
    const rawBody = JSON.stringify(event);
    const req = buildReq({ rawBody, body: event });
    const res = buildRes();

    await handler(req, res);

    assert.deepEqual(
      calls,
      [],
      `unsigned checkout reached a paid or messaging API:\n${outboundBlob()}`,
    );
    assert.equal(res.statusCode, 401);
    assert.equal(res.payload?.reviewDraft, undefined);
  });

  test('wrong signature is rejected before Anthropic, Hospitable, or Quo', async () => {
    const event = checkoutEvent({
      fullName: 'Wrong Signature Guest',
      propertyName: 'Wrong Signature Property',
    });
    const rawBody = JSON.stringify(event);
    const forged = sign(rawBody).replace(/.$/, (last) => (last === 'a' ? 'b' : 'a'));
    const req = buildReq({ rawBody, body: event, signature: forged });
    const res = buildRes();

    await handler(req, res);

    assert.deepEqual(calls, [], `wrong signature still called out:\n${outboundBlob()}`);
    assert.equal(res.statusCode, 401);
  });

  test('signature shorter than the digest does not throw and does not call out', async () => {
    const event = checkoutEvent({
      fullName: 'Short Signature Guest',
      propertyName: 'Short Signature Property',
    });
    const rawBody = JSON.stringify(event);
    const req = buildReq({ rawBody, body: event, signature: 'aa' });
    const res = buildRes();

    await assert.doesNotReject(() => handler(req, res));
    assert.deepEqual(calls, [], `short signature still called out:\n${outboundBlob()}`);
    assert.equal(res.statusCode, 401);
  });

  test('a signature over a different body cannot select the payload that is processed', async () => {
    const signed = checkoutEvent({
      fullName: 'SIGNED_GUEST_MARKER',
      propertyName: 'Signed Property',
      reservationId: 'reservation-signed',
    });
    const swapped = checkoutEvent({
      fullName: 'SWAPPED_GUEST_MARKER',
      propertyName: 'Swapped Property',
      reservationId: 'reservation-swapped',
    });
    const rawBody = JSON.stringify(signed);
    const req = buildReq({
      rawBody,
      body: swapped,
      signature: sign(rawBody),
    });
    const res = buildRes();

    await handler(req, res);

    const blob = outboundBlob();
    assert.equal(blob.includes('SWAPPED_GUEST_MARKER'), false, blob);
    assert.equal(blob.includes('Swapped Property'), false, blob);
    assert.equal(blob.includes('reservation-swapped'), false, blob);
    if (calls.length === 0) {
      assert.equal(res.statusCode, 401);
    } else {
      assert.equal(res.statusCode, 200, blob);
      assert.equal(blob.includes('SIGNED_GUEST_MARKER'), true, blob);
      assert.equal(blob.includes('Signed Property'), true, blob);
    }
  });

  test('valid signature over the raw body is what authorizes the checkout side effects', async () => {
    const event = checkoutEvent({
      fullName: 'SIGNED_GUEST_MARKER',
      propertyName: 'Signed Property',
    });
    const rawBody = JSON.stringify(event);
    const req = buildReq({ rawBody, body: event, signature: sign(rawBody) });
    const res = buildRes();

    await handler(req, res);

    const blob = outboundBlob();
    assert.equal(res.statusCode, 200, blob);
    assert.equal(calls.some((call) => call.host === 'api.anthropic.com'), true, blob);
    assert.equal(calls.some((call) => call.host === 'api.openphone.com'), true, blob);
    assert.equal(calls.some((call) => call.host === 'public.api.hospitable.com'), true, blob);
    assert.equal(blob.includes('SIGNED_GUEST_MARKER'), true, blob);
    assert.equal(blob.includes('Signed Property'), true, blob);
    const sms = calls.find((call) => call.host === 'api.openphone.com');
    const prompt = calls.find((call) => call.host === 'api.anthropic.com');
    assert.equal(sms.content.includes('SIGNED_GUEST_MARKER'), true);
    assert.equal(prompt.prompt.includes('SIGNED_GUEST_MARKER'), true);
  });

  test('signature is over the raw bytes, not a re-serialized body', async () => {
    const event = checkoutEvent({
      fullName: 'Pretty Guest',
      propertyName: 'Pretty Property',
    });
    const rawBody = JSON.stringify(event, null, 2);
    assert.notEqual(rawBody, JSON.stringify(event));
    const req = buildReq({
      rawBody,
      body: JSON.parse(rawBody),
      signature: sign(rawBody),
    });
    const res = buildRes();

    await handler(req, res);

    const blob = outboundBlob();
    assert.equal(res.statusCode, 200, blob);
    assert.equal(blob.includes('Pretty Guest'), true, blob);
    assert.equal(blob.includes('Pretty Property'), true, blob);
  });

  test('secret stays enforced in local development when it is configured', async () => {
    applyEnv({
      ...productionEnv(),
      NODE_ENV: 'development',
      VERCEL_ENV: 'development',
    });
    const event = checkoutEvent({
      fullName: 'Dev Unsigned Guest',
      propertyName: 'Dev Unsigned Property',
    });
    const rawBody = JSON.stringify(event);
    const req = buildReq({ rawBody, body: event });
    const res = buildRes();

    await handler(req, res);

    assert.deepEqual(calls, [], `development skipped a configured secret:\n${outboundBlob()}`);
    assert.equal(res.statusCode, 401);
  });

  test('missing secret rejects the checkout in production before any outbound call', async () => {
    applyEnv({
      NODE_ENV: 'production',
      VERCEL_ENV: 'production',
      ANTHROPIC_API_KEY: 'placeholder-anthropic-key',
      QUO_API_KEY: 'placeholder-quo-key',
      HOSPITABLE_API: 'placeholder-hospitable-token',
    });
    const event = checkoutEvent({
      fullName: 'No Secret Guest http://untrusted.example/phish',
      propertyName: 'No Secret Property',
    });
    const rawBody = JSON.stringify(event);
    const req = buildReq({ rawBody, body: event, signature: sign(rawBody) });
    const res = buildRes();

    await handler(req, res);

    assert.deepEqual(calls, [], `production without a secret still called out:\n${outboundBlob()}`);
    assert.equal(res.statusCode, 401);
  });

  test('missing secret in local development still allows a checkout for the documented test bypass', async () => {
    applyEnv({
      NODE_ENV: 'development',
      VERCEL_ENV: 'development',
      ANTHROPIC_API_KEY: 'placeholder-anthropic-key',
      QUO_API_KEY: 'placeholder-quo-key',
      HOSPITABLE_API: 'placeholder-hospitable-token',
    });
    const event = checkoutEvent({
      fullName: 'Local Dev Guest',
      propertyName: 'Local Dev Property',
    });
    const rawBody = JSON.stringify(event);
    const req = buildReq({ rawBody, body: event });
    const res = buildRes();

    await handler(req, res);

    const blob = outboundBlob();
    assert.equal(res.statusCode, 200, blob);
    assert.equal(blob.includes('Local Dev Guest'), true, blob);
  });

  test('unsigned non-checkout and non-VRBO events are rejected before any outbound call', async () => {
    const nonCheckout = checkoutEvent({
      fullName: 'Not Checkout Guest',
      propertyName: 'Not Checkout Property',
      action: 'reservation.created',
    });
    const nonVrbo = checkoutEvent({
      fullName: 'Other Platform Guest',
      propertyName: 'Other Platform Property',
      platform: 'airbnb',
    });

    for (const event of [nonCheckout, nonVrbo]) {
      calls.length = 0;
      const rawBody = JSON.stringify(event);
      const res = buildRes();
      await handler(buildReq({ rawBody, body: event }), res);
      assert.deepEqual(calls, [], outboundBlob());
      assert.equal(res.statusCode, 401, JSON.stringify(res.payload));
    }
  });

  test('verifyHospitableSignature rejects missing and mismatched signatures when the secret is set', async () => {
    const event = checkoutEvent({
      fullName: 'Function Guest',
      propertyName: 'Function Property',
    });
    const rawBody = JSON.stringify(event);
    const valid = buildReq({ rawBody, body: event, signature: sign(rawBody) });
    const missing = buildReq({ rawBody, body: event });
    const mismatched = buildReq({
      rawBody,
      body: event,
      signature: sign(rawBody, 'placeholder-other-secret'),
    });

    assert.equal(await verifyHospitableSignature(valid), true);
    assert.equal(await verifyHospitableSignature(missing), false);
    assert.equal(await verifyHospitableSignature(mismatched), false);
    assert.equal(await verifyHospitableSignature(buildReq({
      rawBody,
      body: event,
      signature: 'aa',
    })), false);
  });

  test('digest comparison uses a constant-time equality check', () => {
    const authSource = readFileSync(new URL('../lib/webhook-auth.js', import.meta.url), 'utf8');
    const handlerSource = readFileSync(new URL('../api/checkout-webhook.js', import.meta.url), 'utf8');
    assert.match(`${authSource}\n${handlerSource}`, /timingSafeEqual/);
  });
});
