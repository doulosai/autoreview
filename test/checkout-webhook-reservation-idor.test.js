/**
 * Security contract for the public checkout webhook.
 *
 * Hospitable signs the exact raw POST body with HMAC-SHA256 and puts the hex
 * digest in the Signature header. This app's key is the HOSPITABLE_WEBHOOK_SECRET
 * environment variable. Verification has to use those raw bytes: a second read of
 * a parsed body, query string, or header is not the authorized event.
 *
 * A reservation is read only when that signature matches and data.reservation.id
 * in the verified event is a UUID. The id is percent-encoded in the Hospitable
 * messages URL. The HTTP response never includes the review text or guest message
 * bodies. Guest and property names are capped so the Quo/OpenPhone message
 * content stays within the provider maxLength of 1600, while the owner text
 * still contains the review.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import handler from '../api/checkout-webhook.js';
import { getReservationTranscript } from '../lib/hospitable-client.js';

const WEBHOOK_SECRET = 'placeholder-webhook-secret';
const HOSPITABLE_TOKEN = 'placeholder-hospitable-token';
const ANTHROPIC_KEY = 'placeholder-anthropic-key';
const QUO_KEY = 'placeholder-quo-key';

const RESERVATION_A = '11111111-1111-4111-8111-111111111111';
const RESERVATION_B = '22222222-2222-4222-8222-222222222222';
const RESERVATION_QUERY = '33333333-3333-4333-8333-333333333333';
const GUEST_A = 'alpha-private-gate-code';
const GUEST_B = 'bravo-private-arrival-note';
const HOST_MARKER = 'host-only-scheduling-note';
const MODEL_TEXT = 'MODEL_REVIEW_OUTPUT';
const QUO_CONTENT_MAX = 1600;
const HOSPITABLE_ORIGIN = 'https://public.api.hospitable.com';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const QUO_URL = 'https://api.openphone.com/v1/messages';

function sign(raw, secret = WEBHOOK_SECRET) {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

function eventBody({ reservationId, fullName, propertyName, decoyId }) {
  return {
    id: '01GTKD6ZYFVQMR0RWP4HBBHNZC',
    action: 'reservation.checkout',
    created: '2023-10-01T09:35:24Z',
    version: '1.0',
    data: {
      id: decoyId,
      platform: 'homeaway',
      guest: {
        first_name: 'Ada',
        last_name: 'Guest',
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

function pretty(value) {
  return JSON.stringify(value, null, 2);
}

function messagesFor(text) {
  return [
    { sender_type: 'host', body: HOST_MARKER },
    { sender_type: 'guest', body: '   ' },
    { sender_type: 'guest', body: `  ${text}  ` },
  ];
}

function createRequest(raw, { signature, body, queryId = RESERVATION_QUERY } = {}) {
  const req = Readable.from([Buffer.from(raw, 'utf8')]);
  req.method = 'POST';
  req.url = `/api/checkout-webhook?reservationId=${queryId}`;
  req.headers = {
    'content-type': 'application/json',
    'x-reservation-id': queryId,
  };
  if (signature !== undefined) req.headers.signature = signature;
  const parsed = body === undefined ? JSON.parse(raw) : body;
  Object.defineProperty(req, 'body', {
    configurable: true,
    enumerable: true,
    get() {
      return parsed;
    },
  });
  req.query = { reservationId: queryId };
  return req;
}

function createResponse() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
    getHeader(name) {
      return this.headers[name];
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end(payload) {
      if (payload !== undefined && this.body === undefined) {
        try {
          this.body = JSON.parse(String(payload));
        } catch {
          this.body = payload;
        }
      }
      return this;
    },
  };
}

function installFetch(quoMode) {
  const calls = { hospitable: [], anthropic: [], quo: [] };
  const byReservation = new Map([
    [RESERVATION_A, messagesFor(GUEST_A)],
    [RESERVATION_B, messagesFor(GUEST_B)],
  ]);

  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.startsWith(`${HOSPITABLE_ORIGIN}/`)) {
      calls.hospitable.push({
        url: href,
        authorization: options.headers?.Authorization,
      });
      const pathId = href.split('/v2/reservations/')[1]?.split('/messages')[0] ?? '';
      let decoded = pathId;
      try {
        decoded = decodeURIComponent(pathId);
      } catch {
        decoded = pathId;
      }
      return Response.json({ data: byReservation.get(decoded) ?? messagesFor('unexpected-reservation') });
    }

    if (href === ANTHROPIC_URL) {
      const body = JSON.parse(options.body);
      calls.anthropic.push({ prompt: body.messages?.[0]?.content ?? '' });
      return Response.json({ content: [{ type: 'text', text: MODEL_TEXT }] });
    }

    if (href === QUO_URL) {
      const body = JSON.parse(options.body);
      calls.quo.push(body);
      const tooLong = (body.content?.length ?? 0) > QUO_CONTENT_MAX;
      if (quoMode === 'unavailable' || tooLong) {
        return new Response(JSON.stringify({ error: 'rejected' }), {
          status: quoMode === 'unavailable' ? 500 : 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({ data: { id: 'msg_placeholder' } });
    }

    throw new Error(`unexpected fetch ${href}`);
  };

  return calls;
}

function useEnv(values) {
  const keys = ['HOSPITABLE_WEBHOOK_SECRET', 'HOSPITABLE_API', 'ANTHROPIC_API_KEY', 'QUO_API_KEY'];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value;
  }
  const log = console.log;
  const error = console.error;
  const warn = console.warn;
  console.log = () => {};
  console.error = () => {};
  console.warn = () => {};
  return () => {
    console.log = log;
    console.error = error;
    console.warn = warn;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

const baseEnv = {
  HOSPITABLE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  HOSPITABLE_API: HOSPITABLE_TOKEN,
  ANTHROPIC_API_KEY: ANTHROPIC_KEY,
  QUO_API_KEY: QUO_KEY,
};

async function post(raw, options = {}) {
  const restoreEnv = useEnv(options.env ?? baseEnv);
  const previousFetch = globalThis.fetch;
  const calls = installFetch(options.quoMode ?? 'spec');
  const req = createRequest(raw, options);
  const res = createResponse();
  try {
    await handler(req, res);
    return { res, calls };
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv();
  }
}

function responseText(res) {
  return JSON.stringify(res.body ?? null);
}

function hospitablePath(url) {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
}

test('unsigned caller does not receive a review built from another reservation', async () => {
  const raw = pretty(eventBody({
    reservationId: RESERVATION_B,
    fullName: 'Ada'.repeat(800),
    propertyName: 'Cabin'.repeat(800),
    decoyId: RESERVATION_QUERY,
  }));
  const { res, calls } = await post(raw);

  const problems = [];
  if (res.statusCode !== 401) problems.push(`status was ${res.statusCode}, expected 401`);
  if (responseText(res).includes(MODEL_TEXT)) problems.push('response included the review text');
  if (responseText(res).includes(GUEST_B)) problems.push('response included the guest message');
  if (calls.hospitable.length !== 0) {
    problems.push(`host token was used to read ${calls.hospitable.map((call) => call.url).join(' ')}`);
  }
  if (calls.anthropic.some((call) => call.prompt.includes(GUEST_B))) {
    problems.push('guest message was copied into the model prompt');
  }
  assert.deepEqual(problems, []);
});

test('signature over a different body does not authorize the posted reservation', async () => {
  const authorized = pretty(eventBody({
    reservationId: RESERVATION_A,
    fullName: 'Ada Guest',
    propertyName: 'Delta Dawn',
    decoyId: RESERVATION_QUERY,
  }));
  const posted = pretty(eventBody({
    reservationId: RESERVATION_B,
    fullName: 'Ada Guest',
    propertyName: 'Delta Dawn',
    decoyId: RESERVATION_QUERY,
  }));
  const { res, calls } = await post(posted, { signature: sign(authorized) });

  const problems = [];
  if (res.statusCode !== 401) problems.push(`status was ${res.statusCode}, expected 401`);
  if (calls.hospitable.length !== 0) {
    problems.push(`read ${calls.hospitable.map((call) => call.url).join(' ')}`);
  }
  if (responseText(res).includes(MODEL_TEXT) || responseText(res).includes(GUEST_B)) {
    problems.push('response included review or guest message text');
  }
  assert.deepEqual(problems, []);
});

test('reservation read uses the id from the verified raw body', async () => {
  const raw = pretty(eventBody({
    reservationId: RESERVATION_A,
    fullName: 'Ada Guest',
    propertyName: 'Delta Dawn',
    decoyId: RESERVATION_B,
  }));
  const parsedAttack = eventBody({
    reservationId: RESERVATION_B,
    fullName: 'Attacker'.repeat(400),
    propertyName: 'Injected'.repeat(400),
    decoyId: RESERVATION_B,
  });
  const { res, calls } = await post(raw, {
    signature: sign(raw),
    body: parsedAttack,
    queryId: RESERVATION_B,
    quoMode: 'unavailable',
  });

  const expectedUrl = `${HOSPITABLE_ORIGIN}/v2/reservations/${encodeURIComponent(RESERVATION_A)}/messages`;
  const problems = [];
  const urls = calls.hospitable.map((call) => hospitablePath(call.url));
  if (urls.length !== 1 || urls[0] !== expectedUrl) {
    problems.push(`fetched ${urls.join(' ') || 'nothing'} instead of ${expectedUrl}`);
  }
  if (calls.hospitable.some((call) => call.authorization !== `Bearer ${HOSPITABLE_TOKEN}`)) {
    problems.push('reservation read did not use the host bearer token');
  }
  const prompt = calls.anthropic.map((call) => call.prompt).join('\n');
  if (!prompt.includes(GUEST_A) || prompt.includes(GUEST_B) || prompt.includes(HOST_MARKER)) {
    problems.push('model prompt did not contain only the signed reservation guest messages');
  }
  if (responseText(res).includes(MODEL_TEXT) || responseText(res).includes(GUEST_A) || responseText(res).includes(GUEST_B)) {
    problems.push('response included review or guest message text');
  }
  assert.deepEqual(problems, []);
});

test('non-uuid reservation id is not sent to Hospitable', async () => {
  const raw = pretty(eventBody({
    reservationId: '../../v2/reservations/not-a-reservation',
    fullName: 'Ada Guest',
    propertyName: 'Delta Dawn',
    decoyId: RESERVATION_A,
  }));
  const { res, calls } = await post(raw, { signature: sign(raw) });

  const problems = [];
  if (calls.hospitable.length !== 0) {
    problems.push(`requested ${calls.hospitable.map((call) => call.url).join(' ')}`);
  }
  if (responseText(res).includes(MODEL_TEXT) || responseText(res).includes('unexpected-reservation')) {
    problems.push('response included review text for a non-uuid reservation');
  }
  assert.deepEqual(problems, []);
});

test('provider rejection does not return the review text', async () => {
  const raw = pretty(eventBody({
    reservationId: RESERVATION_A,
    fullName: 'Ada Guest',
    propertyName: 'Delta Dawn',
    decoyId: RESERVATION_B,
  }));
  const { res, calls } = await post(raw, {
    signature: sign(raw),
    quoMode: 'unavailable',
  });

  const problems = [];
  const expectedUrl = `${HOSPITABLE_ORIGIN}/v2/reservations/${encodeURIComponent(RESERVATION_A)}/messages`;
  const urls = calls.hospitable.map((call) => hospitablePath(call.url));
  if (urls.length !== 1 || urls[0] !== expectedUrl) {
    problems.push(`fetched ${urls.join(' ') || 'nothing'} instead of ${expectedUrl}`);
  }
  const prompt = calls.anthropic.map((call) => call.prompt).join('\n');
  if (!prompt.includes(GUEST_A) || prompt.includes(HOST_MARKER)) {
    problems.push('model prompt did not use the guest message from the signed reservation');
  }
  if (calls.quo.length !== 1 || !calls.quo[0].content.includes(MODEL_TEXT)) {
    problems.push('owner text was not sent the review');
  }
  if (responseText(res).includes(MODEL_TEXT) || responseText(res).includes(GUEST_A)) {
    problems.push('response included review or guest message text');
  }
  if (urls.some((url) => url.includes(RESERVATION_B) || url.includes(RESERVATION_QUERY))) {
    problems.push('fetched a reservation id that was not in the verified event');
  }
  assert.deepEqual(problems, []);
});

test('guest and property names are capped to the text provider limit', async () => {
  const raw = pretty(eventBody({
    reservationId: RESERVATION_A,
    fullName: 'N'.repeat(5000),
    propertyName: 'P'.repeat(5000),
    decoyId: RESERVATION_B,
  }));
  const { res, calls } = await post(raw, { signature: sign(raw), quoMode: 'spec' });

  const problems = [];
  if (res.statusCode === 401) problems.push('valid signature was rejected');
  for (const body of calls.quo) {
    if ((body.content?.length ?? 0) > QUO_CONTENT_MAX) {
      problems.push(`text provider content length was ${body.content.length}, limit is ${QUO_CONTENT_MAX}`);
    }
    if (!body.content.includes(MODEL_TEXT)) problems.push('capped owner text dropped the review');
  }
  if (calls.quo.length === 0) problems.push('owner text was not sent');
  if (responseText(res).includes(MODEL_TEXT) || responseText(res).includes(GUEST_A)) {
    problems.push('response included review or guest message text');
  }
  assert.deepEqual(problems, []);
});

test('missing webhook secret rejects the request before any reservation read', async () => {
  const raw = pretty(eventBody({
    reservationId: RESERVATION_B,
    fullName: 'Ada Guest',
    propertyName: 'Delta Dawn',
    decoyId: RESERVATION_A,
  }));
  const { res, calls } = await post(raw, {
    signature: sign(raw),
    env: {
      HOSPITABLE_API: HOSPITABLE_TOKEN,
      ANTHROPIC_API_KEY: ANTHROPIC_KEY,
      QUO_API_KEY: QUO_KEY,
    },
  });

  const problems = [];
  if (res.statusCode !== 401) problems.push(`status was ${res.statusCode}, expected 401`);
  if (calls.hospitable.length !== 0) problems.push('reservation was read without a webhook secret');
  if (responseText(res).includes(MODEL_TEXT) || responseText(res).includes(GUEST_B)) {
    problems.push('response included review or guest message text');
  }
  assert.deepEqual(problems, []);
});

test('reservation id is encoded in the Hospitable messages URL', async () => {
  const restoreEnv = useEnv({ HOSPITABLE_API: HOSPITABLE_TOKEN });
  const previousFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return Response.json({ data: [] });
  };
  const reservationId = 'abc/def?x=1';
  try {
    await getReservationTranscript(reservationId);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv();
  }

  const expected = `${HOSPITABLE_ORIGIN}/v2/reservations/${encodeURIComponent(reservationId)}/messages`;
  assert.deepEqual(urls, [expected]);
});
