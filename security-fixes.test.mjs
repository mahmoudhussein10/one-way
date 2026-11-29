import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  ADMIN_SESSION_COOKIE,
  authorized,
  createAdminSession,
  memorySessionStore,
  rateLimitKey,
  revokeAdminSession,
  securityHeaders,
  validateAdminSession
} from './lib/server-api.js';
import { normalizePhone, phoneHash, phoneLookupHash } from './lib/phone-lookup.js';

const appSource = await readFile(new URL('./app.js', import.meta.url), 'utf8');
const envExample = await readFile(new URL('./.env.example', import.meta.url), 'utf8');

async function withEnv(patch, fn) {
  const saved = {};
  for (const key of Object.keys(patch)) {
    saved[key] = process.env[key];
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  try { return await fn(); } finally {
    for (const key of Object.keys(patch)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('rate-limit keys are stable for the same inputs and change with the secret', async () => {
  const first = await withEnv({ RATE_LIMIT_SECRET: 'secret-one-32-bytes-long-enough!' }, () => rateLimitKey('leads', '127.0.0.1'));
  const same = await withEnv({ RATE_LIMIT_SECRET: 'secret-one-32-bytes-long-enough!' }, () => rateLimitKey('leads', '127.0.0.1'));
  const other = await withEnv({ RATE_LIMIT_SECRET: 'secret-two-32-bytes-long-enough!' }, () => rateLimitKey('leads', '127.0.0.1'));
  assert.equal(first, same);
  assert.notEqual(first, other);
});

test('without a dedicated secret the rate-limit key is derived, never the raw token', async () => {
  const token = 'a'.repeat(32);
  const derived = await withEnv({ RATE_LIMIT_SECRET: undefined, ADMIN_TOKEN: token }, () => rateLimitKey('leads', '10.0.0.1'));
  const raw = createHmac('sha256', token).update('leads:10.0.0.1').digest('hex');
  const derivedAgain = await withEnv({ RATE_LIMIT_SECRET: undefined, ADMIN_TOKEN: token }, () => rateLimitKey('leads', '10.0.0.1'));
  assert.notEqual(derived, raw);
  assert.equal(derived, derivedAgain);
});

test('admin sessions: create validates, revoke and expiry invalidate', async () => {
  const store = memorySessionStore();
  const session = await createAdminSession(store);
  assert.match(session.id, /^[0-9a-f]{64}$/);
  assert.equal(await validateAdminSession(store, session.id), true);
  assert.equal(await validateAdminSession(store, '0'.repeat(64)), false);
  assert.equal(await validateAdminSession(store, 'not-a-session-id'), false);
  await revokeAdminSession(store, session.id);
  assert.equal(await validateAdminSession(store, session.id), false);

  const expired = await createAdminSession(store, -1);
  assert.equal(await validateAdminSession(store, expired.id), false);
});

test('authorized accepts Bearer, session cookie, and the deprecated raw-token cookie', async () => {
  const token = 'b'.repeat(32);
  await withEnv({ ADMIN_TOKEN: token }, async () => {
    const store = memorySessionStore();
    const session = await createAdminSession(store);
    const bearerReq = { headers: { authorization: `Bearer ${token}` } };
    assert.equal(await authorized(bearerReq, store), true);
    const sessionReq = { headers: { cookie: `${ADMIN_SESSION_COOKIE}=${session.id}` } };
    assert.equal(await authorized(sessionReq, store), true);
    const legacyReq = { headers: { cookie: `${ADMIN_SESSION_COOKIE}=${token}` } };
    assert.equal(await authorized(legacyReq, store), true);
    const wrongReq = { headers: { cookie: `${ADMIN_SESSION_COOKIE}=${'f'.repeat(64)}` } };
    assert.equal(await authorized(wrongReq, store), false);
    const emptyReq = { headers: {} };
    assert.equal(await authorized(emptyReq, store), false);
  });
});

test('security headers include the full CSP and framing denial', () => {
  const headers = securityHeaders();
  assert.match(headers['content-security-policy'], /default-src 'self'/);
  assert.match(headers['content-security-policy'], /script-src 'self' https:\/\/connect\.facebook\.net/);
  assert.match(headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['referrer-policy'], 'same-origin');
});

test('idempotency key persists in sessionStorage and rotates on success', () => {
  assert.ok(appSource.includes('sessionStorage.getItem(idempotencyStorageKey)'));
  assert.ok(appSource.includes('sessionStorage.setItem(idempotencyStorageKey'));
  assert.ok(appSource.includes('sessionStorage.removeItem(idempotencyStorageKey)'));
  assert.ok(appSource.includes('owf_idempotency_key:${formCampaignSlug}'));
  const successCheck = appSource.indexOf("if (typeof result.id !== 'string'");
  assert.ok(successCheck >= 0);
  const resetCall = appSource.indexOf('resetIdempotencyKey();', successCheck);
  assert.ok(resetCall > successCheck, 'key rotates only after the server confirms the lead');
});

test('env template documents the dedicated secrets', () => {
  assert.ok(envExample.includes('RATE_LIMIT_SECRET='));
  assert.ok(envExample.includes('PHONE_LOOKUP_SECRET='));
  assert.ok(envExample.includes('LEADS_ENCRYPTION_KEY='));
});

test('phone lookup: normalization matches the submission rule, hashes are secret-keyed', () => {
  assert.equal(normalizePhone('+20 100 123 4567'), '1001234567');
  assert.equal(normalizePhone('01001234567'), '1001234567');
  assert.equal(normalizePhone('011-1234-5678'), '1112345678');
  assert.equal(normalizePhone('12345'), '');
  assert.equal(normalizePhone('02012345678'), '');
  const digest = phoneLookupHash('01001234567', 'lookup-secret-32-bytes-long!!');
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(phoneLookupHash('01001234567', 'lookup-secret-32-bytes-long!!'), digest);
  assert.notEqual(phoneLookupHash('01001234567', 'another-secret-32-bytes-long!!'), digest);
  assert.notEqual(digest, createHmac('sha256', 'lookup-secret-32-bytes-long!!').update('1001234567').digest('hex'));
  assert.throws(() => phoneHash('1001234567', ''), /lookup secret/);
});
