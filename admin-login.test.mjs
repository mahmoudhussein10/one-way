import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { matchesAdminLogin, matchesAdminToken } from './lib/server-api.js';

const originalToken = process.env.ADMIN_TOKEN;
const originalHash = process.env.ADMIN_LOGIN_HASH;
try {
  process.env.ADMIN_TOKEN = 'test-internal-token-with-at-least-32-bytes';
  delete process.env.ADMIN_LOGIN_HASH;
  assert.equal(await matchesAdminLogin(process.env.ADMIN_TOKEN), true);
  assert.equal(await matchesAdminLogin('1234567'), false);
  const password = '7654321';
  const salt = randomBytes(16);
  process.env.ADMIN_LOGIN_HASH = `scrypt-v1:${salt.toString('base64')}:${scryptSync(password, salt, 32).toString('base64')}`;
  assert.equal(await matchesAdminLogin(password), true);
  assert.equal(await matchesAdminLogin('7654320'), false);
  assert.equal(await matchesAdminLogin(process.env.ADMIN_TOKEN), false);
  for (const invalid of [null, 7654321, '', 'x'.repeat(257)]) assert.equal(await matchesAdminLogin(invalid), false);
  assert.equal(matchesAdminToken(password), false);
  assert.equal(matchesAdminToken(process.env.ADMIN_TOKEN), true);
  for (const malformed of ['broken', 'scrypt-v1:a:b', 'scrypt-v1:!:!', `scrypt-v2:${salt.toString('base64')}:${randomBytes(32).toString('base64')}`]) {
    process.env.ADMIN_LOGIN_HASH = malformed;
    assert.equal(await matchesAdminLogin(password), false);
    assert.equal(await matchesAdminLogin(process.env.ADMIN_TOKEN), false);
  }
  console.log('Admin login checks passed: hashed password, rejection, legacy fallback, independent API token, malformed hash.');
} finally {
  if (originalToken === undefined) delete process.env.ADMIN_TOKEN; else process.env.ADMIN_TOKEN = originalToken;
  if (originalHash === undefined) delete process.env.ADMIN_LOGIN_HASH; else process.env.ADMIN_LOGIN_HASH = originalHash;
}
