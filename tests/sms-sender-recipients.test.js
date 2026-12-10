/**
 * Spec for the checkout SMS sender.
 *
 * The sender must take the business sending number, the owner's destination
 * number, and the Quo phone resource id from the environment on every send:
 *   QUO_FROM, OWNER_PHONE, QUO_PHONE_NUMBER_ID
 *
 * It must not keep those values in source, including comments. These tests
 * fail while literals are still compiled into lib/sms-sender.js.
 */

import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const senderPath = join(root, 'lib/sms-sender.js');

const PLACEHOLDER_KEY = 'quo-test-key';
const PLACEHOLDER_FROM = '+15555550100';
const PLACEHOLDER_TO = '+15555550199';
const PLACEHOLDER_ID = 'PN_TEST_PLACEHOLDER';

const RECIPIENT_ENV = ['QUO_FROM', 'OWNER_PHONE', 'QUO_PHONE_NUMBER_ID'];

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label} did not match the configured environment value`);
  }
}

function loadSender() {
  const url = `${pathToFileURL(senderPath).href}?t=${Date.now()}-${Math.random()}`;
  return import(url);
}

function withFetchMock(run) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ data: { id: 'msg_test' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return Promise.resolve()
    .then(() => run(calls))
    .finally(() => {
      globalThis.fetch = original;
    });
}

function assignRecipientEnv(values) {
  const previous = {};
  for (const name of ['QUO_API_KEY', ...RECIPIENT_ENV]) {
    previous[name] = process.env[name];
  }
  process.env.QUO_API_KEY = PLACEHOLDER_KEY;
  for (const name of RECIPIENT_ENV) {
    if (values[name] === undefined) delete process.env[name];
    else process.env[name] = values[name];
  }
  return () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

test('sms-sender source does not embed a telephone number or phone resource id', () => {
  const src = readFileSync(senderPath, 'utf8');
  const forbidden = [
    ['E.164 literal', /\+1\d{10}/],
    ['parenthesized telephone number', /\(\d{3}\)\s*\d{3}-\d{4}/],
    ['dashed telephone number', /\b\d{3}-\d{3}-\d{4}\b/],
    ['quoted phone resource id', /['"]PN[A-Za-z0-9]+['"]/],
    ['bare phone resource id', /\bPN[A-Z0-9]{6,}\b/],
  ];
  for (const [label, pattern] of forbidden) {
    if (pattern.test(src)) {
      throw new Error(`lib/sms-sender.js still contains an embedded ${label}`);
    }
  }
});

test('sendOwnerSMS does not call Quo when a recipient setting is missing', async () => {
  const configured = {
    QUO_FROM: PLACEHOLDER_FROM,
    OWNER_PHONE: PLACEHOLDER_TO,
    QUO_PHONE_NUMBER_ID: PLACEHOLDER_ID,
  };

  for (const missing of RECIPIENT_ENV) {
    const values = { ...configured };
    delete values[missing];
    const restore = assignRecipientEnv(values);
    try {
      await withFetchMock(async (calls) => {
        const { sendOwnerSMS } = await loadSender();
        let refused = false;
        try {
          await sendOwnerSMS('Checkout alert');
        } catch {
          refused = true;
        }
        if (!refused) {
          throw new Error(`sendOwnerSMS completed while ${missing} was unset`);
        }
        if (calls.length !== 0) {
          throw new Error(
            `Quo was called ${calls.length} time(s) while ${missing} was unset`,
          );
        }
      });
    } finally {
      restore();
    }
  }
});

test('sendOwnerSMS addresses Quo from QUO_FROM, OWNER_PHONE, and QUO_PHONE_NUMBER_ID', async () => {
  const restore = assignRecipientEnv({
    QUO_FROM: PLACEHOLDER_FROM,
    OWNER_PHONE: PLACEHOLDER_TO,
    QUO_PHONE_NUMBER_ID: PLACEHOLDER_ID,
  });
  try {
    await withFetchMock(async (calls) => {
      const { sendOwnerSMS } = await loadSender();
      const body = 'Checkout alert for the owner';
      await sendOwnerSMS(body);

      if (calls.length !== 1) {
        throw new Error(`expected one Quo request, saw ${calls.length}`);
      }
      const call = calls[0];
      if (!String(call.url).endsWith('/messages')) {
        throw new Error('sendOwnerSMS did not post to the Quo messages endpoint');
      }
      const payload = JSON.parse(call.init.body);
      assertEqual(payload.from, PLACEHOLDER_FROM, 'from');
      assertEqual(payload.phoneNumberId, PLACEHOLDER_ID, 'phoneNumberId');
      if (!Array.isArray(payload.to) || payload.to.length !== 1) {
        throw new Error('to did not match the configured environment value');
      }
      assertEqual(payload.to[0], PLACEHOLDER_TO, 'to');
      assertEqual(payload.content, body, 'content');

      const authorization = call.init.headers?.Authorization ?? call.init.headers?.authorization;
      assertEqual(authorization, PLACEHOLDER_KEY, 'authorization');
    });
  } finally {
    restore();
  }
});
