/**
 * Owner checkout SMS injection.
 *
 * These tests are the security spec for the checkout alert. They fail while
 * guest and property names from the webhook body are copied into the Quo
 * message, and they pass once those fields are treated as data:
 * - carriage returns, line feeds, and Unicode line/paragraph separators are
 *   removed so a booking payload cannot start a new paragraph
 * - no attacker-supplied link remains (the only URL is the fixed VRBO one)
 * - each interpolated name is at most 80 characters, keeping its leading text
 * - the rest of the alert stays the fixed template
 * - a normal name is still delivered to the single configured recipient
 *
 * The Anthropic and Quo HTTP responses are stubbed. Everything up to that
 * network call — JSON body parsing, the webhook handler, review-generator's
 * request, and sms-sender's request body — runs the product code.
 *
 * Not covered here: lib/review-generator.js also interpolates the same fields
 * into the model prompt. Whether the model echoes them back into the draft
 * depends on the external model, so that channel is not asserted.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/checkout-webhook.js';

const QUO_URL = 'https://api.openphone.com/v1/messages';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const BENIGN_REVIEW = 'Benign draft text.';
const NAME_MAX = 80;
const OFFICIAL_VRBO_URL = 'https://www.vrbo.com/supply/reviews/post-stay-reviews';
const QUO_CONTENT_MAX = 1600;
const LINK = 'https://phish.example/login';

const TEMPLATE_TAIL = [
  '',
  "Here's your draft:",
  '---',
  BENIGN_REVIEW,
  '---',
  '',
  `Submit it here 👉 ${OFFICIAL_VRBO_URL}`,
  '',
  '(Copy the draft above, paste it in, done.)',
];

let originalFetch;
/** @type {string[]} */
let callOrder;
/** @type {object[]} */
let quoPayloads;

describe('owner checkout SMS injection', { concurrency: false }, () => {
  beforeEach(() => {
    callOrder = [];
    quoPayloads = [];
    process.env.QUO_API_KEY = 'placeholder-quo-key';
    process.env.ANTHROPIC_API_KEY = 'placeholder-anthropic-key';
    delete process.env.HOSPITABLE_API;
    delete process.env.HOSPITABLE_WEBHOOK_SECRET;
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const href = String(url);
      if (href === ANTHROPIC_URL) {
        callOrder.push('anthropic');
        return jsonResponse({ content: [{ type: 'text', text: BENIGN_REVIEW }] });
      }
      if (href === QUO_URL) {
        callOrder.push('quo');
        quoPayloads.push(JSON.parse(options.body));
        return jsonResponse({ data: { id: 'msg_placeholder' } });
      }
      throw new Error(`unexpected fetch ${href}`);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.QUO_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
  });

  test('a normal checkout name is still texted inside the fixed template', async () => {
    const result = await postCheckout(event({
      guest: { full_name: "Mary-Jane O'Brien" },
      property: { public_name: 'Delta Dawn Retreat' },
    }));

    assert.equal(result.statusCode, 200);
    assert.equal(result.body.message, 'Success — review draft generated and owner notified');
    assertSanitized(result.sms, {
      nameIncludes: "Mary-Jane O'Brien",
      propertyIncludes: 'Delta Dawn Retreat',
    });
  });

  test('guest full_name cannot add a paragraph or a link, with no signature', async () => {
    const result = await postCheckout(event({
      guest: { full_name: injected('Jane Guest') },
      property: { public_name: 'Delta Dawn Retreat' },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, {
      nameIncludes: 'Jane Guest',
      propertyIncludes: 'Delta Dawn Retreat',
    });
  });

  test('a bogus signature header does not stop the same guest full_name injection', async () => {
    const result = await postCheckout(
      event({
        guest: { full_name: injected('Jane Guest') },
        property: { public_name: 'Delta Dawn Retreat' },
      }),
      { 'x-hospitable-signature': 'not-a-valid-signature' },
    );

    assertAccepted(result);
    assertSanitized(result.sms, { nameIncludes: 'Jane Guest' });
  });

  test('sender full_name is used when guest full_name is absent and is constrained', async () => {
    const result = await postCheckout(event({
      guest: { first_name: 'Ignored' },
      sender: { full_name: injected('Sam Sender') },
      property: { public_name: 'Delta Dawn Retreat' },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, {
      nameIncludes: 'Sam Sender',
      propertyIncludes: 'Delta Dawn Retreat',
    });
  });

  test('first_name is constrained when the full name is built from the name parts', async () => {
    const result = await postCheckout(event({
      guest: { first_name: injected('Pat'), last_name: 'Lee' },
      property: { public_name: 'Delta Dawn Retreat' },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, { nameIncludes: 'Pat' });
  });

  test('last_name is constrained when the full name is built from the name parts', async () => {
    const result = await postCheckout(event({
      guest: { first_name: 'Pat', last_name: injected('Lee') },
      property: { public_name: 'Delta Dawn Retreat' },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, { nameIncludes: 'Pat' });
  });

  test('property public_name cannot add a paragraph or a link', async () => {
    const result = await postCheckout(event({
      guest: { full_name: 'Jane Guest' },
      property: { public_name: injected('Delta Dawn Retreat') },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, {
      nameIncludes: 'Jane Guest',
      propertyIncludes: 'Delta Dawn Retreat',
    });
  });

  test('property name is constrained when public_name is absent', async () => {
    const result = await postCheckout(event({
      guest: { full_name: 'Jane Guest' },
      property: { name: injected('Cabin') },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, {
      nameIncludes: 'Jane Guest',
      propertyIncludes: 'Cabin',
    });
  });

  test('listing name is constrained when the property object is absent', async () => {
    const result = await postCheckout(event({
      guest: { full_name: 'Jane Guest' },
      listing: { name: injected('LeGobi Villa') },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, {
      nameIncludes: 'Jane Guest',
      propertyIncludes: 'LeGobi Villa',
    });
  });

  test('a carriage return in the guest name cannot start a new paragraph', async () => {
    const result = await postCheckout(event({
      guest: { full_name: `Jane Guest\rPAYOUT_HOLD ${LINK}` },
      property: { public_name: 'Delta Dawn Retreat' },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, { nameIncludes: 'Jane Guest' });
  });

  test('a CRLF in the property name cannot start a new paragraph', async () => {
    const result = await postCheckout(event({
      guest: { full_name: 'Jane Guest' },
      property: { public_name: `Delta Dawn Retreat\r\nPAYOUT_HOLD ${LINK}` },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, { propertyIncludes: 'Delta Dawn Retreat' });
  });

  test('a Unicode line separator in the guest name cannot start a new paragraph', async () => {
    const result = await postCheckout(event({
      guest: { full_name: `Jane Guest\u2028PAYOUT_HOLD ${LINK}` },
      property: { public_name: 'Delta Dawn Retreat' },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, { nameIncludes: 'Jane Guest' });
  });

  test('a Unicode paragraph separator in the property name cannot start a new paragraph', async () => {
    const result = await postCheckout(event({
      guest: { full_name: 'Jane Guest' },
      property: { public_name: `Delta Dawn Retreat\u2029PAYOUT_HOLD ${LINK}` },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, { propertyIncludes: 'Delta Dawn Retreat' });
  });

  test('a same-line link in the guest name is not sent', async () => {
    const result = await postCheckout(event({
      guest: { full_name: `Jane ${LINK} Guest` },
      property: { public_name: 'Delta Dawn Retreat' },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, { nameIncludes: 'Jane' });
    assert.match(result.sms.content, /Guest/);
  });

  test('a same-line link in the property name is not sent', async () => {
    const result = await postCheckout(event({
      guest: { full_name: 'Jane Guest' },
      property: { public_name: `Cabin ${LINK}` },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, {
      nameIncludes: 'Jane Guest',
      propertyIncludes: 'Cabin',
    });
  });

  test('an overlong guest name is capped and the trailing marker is dropped', async () => {
    const result = await postCheckout(event({
      guest: { full_name: 'Jordan Lee' + 'A'.repeat(NAME_MAX) + 'TAIL_MARKER' },
      property: { public_name: 'Delta Dawn Retreat' },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, {
      nameIncludes: 'Jordan Lee',
      propertyIncludes: 'Delta Dawn Retreat',
    });
  });

  test('an overlong property name is capped and the trailing marker is dropped', async () => {
    const result = await postCheckout(event({
      guest: { full_name: 'Jane Guest' },
      property: { public_name: 'Cabin' + 'B'.repeat(NAME_MAX) + 'TAIL_MARKER' },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, {
      nameIncludes: 'Jane Guest',
      propertyIncludes: 'Cabin',
    });
  });

  test('guest and property injection in one booking are both constrained', async () => {
    const result = await postCheckout(event({
      platform: 'HOMEAWAY',
      guest: { full_name: injected('Jane Guest') },
      property: { public_name: injected('Delta Dawn Retreat') },
    }));

    assertAccepted(result);
    assertSanitized(result.sms, {
      nameIncludes: 'Jane Guest',
      propertyIncludes: 'Delta Dawn Retreat',
    });
  });

  test('a name that is only a link does not add that link to the alert', async () => {
    const result = await postCheckout(event({
      guest: { full_name: LINK },
      property: { public_name: LINK },
    }));

    assertAccepted(result);
    assertSanitized(result.sms);
  });
});

function injected(prefix) {
  return `${prefix}\n\nPAYOUT_HOLD confirm now ${LINK}`;
}

function event(data) {
  const { platform = 'homeaway', ...rest } = data;
  return JSON.stringify({
    action: 'reservation.checkout',
    data: { platform, ...rest },
  });
}

/**
 * Same JSON object the Vercel Node helper produces for application/json:
 * body bytes decoded as text, then JSON.parse (newlines in strings survive).
 */
function parseWebhookBody(rawJson) {
  const str = Buffer.from(rawJson).toString();
  return str ? JSON.parse(str) : {};
}

async function postCheckout(rawJson, headers = {}) {
  const req = {
    method: 'POST',
    headers,
    body: parseWebhookBody(rawJson),
  };
  const res = createRes();
  await handler(req, res);
  return {
    statusCode: res.statusCode,
    body: res.body,
    sms: quoPayloads[0],
  };
}

function createRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function assertAccepted(result) {
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.message, 'Success — review draft generated and owner notified');
  assert.deepEqual(callOrder, ['anthropic', 'quo']);
}

function assertSanitized(sms, { nameIncludes, propertyIncludes } = {}) {
  assert.ok(sms, 'sanitized owner SMS should still be submitted');
  assert.equal(sms.to.length, 1);
  assert.equal(typeof sms.content, 'string');
  assert.ok(
    sms.content.length <= QUO_CONTENT_MAX,
    `payload is ${sms.content.length} chars, which the provider would still accept`,
  );

  const lines = sms.content.split('\n');
  assert.deepEqual(lines.slice(1), TEMPLATE_TAIL);
  const header = lines[0];
  const match = header.match(/^📋 VRBO Review — (.*) just checked out of (.*)$/);
  assert.ok(match, `header should stay on one template line: ${JSON.stringify(header)}`);
  const [, name, property] = match;
  assert.ok(name.length <= NAME_MAX, `guest name is ${name.length} characters`);
  assert.ok(property.length <= NAME_MAX, `property name is ${property.length} characters`);
  assert.doesNotMatch(name, lineBreakOrLink);
  assert.doesNotMatch(property, lineBreakOrLink);
  assert.doesNotMatch(sms.content, /phish\.example/);
  assert.doesNotMatch(sms.content, /PAYOUT_HOLD/);
  assert.doesNotMatch(sms.content, /TAIL_MARKER/);
  assert.doesNotMatch(sms.content, /\u2028|\u2029/);
  const urls = sms.content.match(/https?:\/\/\S+/g) || [];
  assert.deepEqual(urls, [OFFICIAL_VRBO_URL]);
  if (nameIncludes) assert.ok(name.includes(nameIncludes), `name was ${JSON.stringify(name)}`);
  if (propertyIncludes) {
    assert.ok(property.includes(propertyIncludes), `property was ${JSON.stringify(property)}`);
  }
}

const lineBreakOrLink = /phish\.example|https?:\/\/|[\r\n\u2028\u2029]/i;
