// integration.test.mjs — REAL DATABASE integration tests ONLY.
//
// This suite runs ONLY against a real PostgreSQL (local via apt/Docker,
// or a scratch database). It NEVER falls back to pg-mem and NEVER treats
// simulated results as validation.
// * No DATABASE_URL set  -> prints "SKIPPED: no real database configured"
//   and exits 0. Never fails, never falls back to pg-mem.
// * DATABASE_URL pointing at a hosted Supabase project -> SKIPPED with a
//   printed reason. This suite targets a LOCAL scratch Postgres; it must
//   never touch a hosted project or production data.
// * DATABASE_URL set to a local Postgres -> applies the ACTUAL migration
//   files (supabase/migrations/*.sql) and seed (supabase/seed.sql) from
//   disk and tests them: migration + seed application and idempotency,
//   RLS per role (anon gets nothing), encryption compatibility with the
//   existing AES-256-GCM code, transaction atomicity, and concurrent
//   duplicate submits (idempotency_hash).
//
// Run against a SCRATCH database only. The suite creates and then deletes
// its own test rows, but it DOES apply the real migration + seed to the
// database it is pointed at. DATABASE_URL must be a superuser (or table
// owner) connection: the RLS checks use SET LOCAL ROLE, which requires
// the connection role to be able to assume anon/authenticated.
//
// RLS role simulation on plain Postgres: Supabase Auth is not present,
// so the suite installs a TEST-ONLY auth.uid() that reads the JWT subject
// from the `request.jwt.claims` setting — the same mechanism Supabase's
// own auth.uid() uses. This override is installed ONLY when auth.users
// is the one-column stub the migration creates on plain Postgres; on a
// real Supabase auth.users it is never touched (and the RLS section is
// skipped). What this does NOT validate: the Supabase Auth end-to-end
// flow (signup/login/JWT issuance) — that stays a Phase 5 item against
// a local Supabase stack or a scratch Supabase project.
//
// Requires: npm run test:integration  (DATABASE_URL=postgres://... node integration.test.mjs)

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';
import { Client, Pool } from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || '';

if (!DATABASE_URL) {
  console.log('SKIPPED: no real database configured');
  process.exit(0);
}

if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(DATABASE_URL).hostname)) {
  console.error('REFUSED: integration tests require a loopback scratch PostgreSQL database.');
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)));
const migrationFiles = readdirSync(join(root, 'supabase', 'migrations'))
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => join(root, 'supabase', 'migrations', name));
const seedFile = join(root, 'supabase', 'seed.sql');

// Test encryption key: a fresh random key, never a production key.
process.env.LEADS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
const { encrypt, decrypt } = await import('./lib/server-api.js');

const client = new Client({ connectionString: DATABASE_URL });
await client.connect();
test.after(async () => { await client.end(); });

const q = (text, params) => client.query(text, params);

async function applyFile(path) {
  await q(readFileSync(path, 'utf8'));
}

// Is auth.users the one-column stub (plain Postgres) or real Supabase Auth?
async function authUsersColumnCount() {
  const { rows } = await q(
    `select count(*)::int as c from information_schema.columns
     where table_schema = 'auth' and table_name = 'users'`,
  );
  return rows[0].c;
}

// Run fn() as a given database role with a given JWT subject, inside a
// transaction that is always rolled back.
async function asRole(role, sub, fn) {
  await q('begin');
  try {
    await q(`set local role ${role}`);
    if (sub) {
      await q('select set_config($1, $2, true)', ['request.jwt.claims', JSON.stringify({ sub })]);
    } else {
      await q("select set_config('request.jwt.claims', '', true)");
    }
    return await fn();
  } finally {
    await q('rollback');
  }
}

const OWNER_ID = randomUUID();
const AGENT_ID = randomUUID();
const ANALYST_ID = randomUUID();
const SAMPLE_ANSWERS = {
  name: 'اختبار التكامل',
  phone: '01012345678',
  workType: 'shop',
  workAddress: 'القاهرة',
  creditHistory: 'regular',
};

test('real DB: migration files apply from disk and are idempotent', async () => {
  for (const file of migrationFiles) await applyFile(file);
  await applyFile(seedFile);
  // Second application must succeed (IF NOT EXISTS / guarded DO blocks).
  for (const file of migrationFiles) await applyFile(file);
  await applyFile(seedFile);
  const { rows } = await q(
    `select table_name from information_schema.tables
     where table_schema = 'public' and table_name in
     ('profiles','campaigns','landing_pages','landing_page_versions',
      'form_schemas','form_schema_versions','leads','lead_events',
      'lead_notes','lead_tags','lead_tag_links','scoring_rules',
      'ad_spend','admin_sessions','audit_log')`,
  );
  assert.equal(rows.length, 15, 'real DB: all 15 platform tables must exist after migration');
  const rls = await q(
    `select count(*)::int as c from pg_class
     where relnamespace = 'public'::regnamespace and relrowsecurity
     and relname in ('profiles','campaigns','landing_pages','landing_page_versions',
      'form_schemas','form_schema_versions','leads','lead_events',
      'lead_notes','lead_tags','lead_tag_links','scoring_rules',
      'ad_spend','admin_sessions','audit_log')`,
  );
  assert.equal(rls.rows[0].c, 15, 'real DB: RLS must be enabled on all 15 tables');
  console.log('real DB: migration + seed applied twice (idempotent); RLS enabled on 15 tables');
});

test('real DB: seed creates the original campaign and backfills leads', async () => {
  const camp = await q("select slug, name, status, platform from public.campaigns where slug = 'original'");
  assert.equal(camp.rows.length, 1, 'real DB: original campaign must exist');
  assert.equal(camp.rows[0].status, 'published');
  assert.equal(camp.rows[0].platform, 'meta');
  const fields = await q(
    `select fs.fields from public.form_schemas fs
     join public.campaigns c on c.id = fs.campaign_id
     where c.slug = 'original' and fs.version = 1`,
  );
  const names = fields.rows[0].fields.map((f) => f.name);
  for (const expected of ['name', 'phone', 'workType', 'workAddress', 'creditHistory', 'consent']) {
    assert.ok(names.includes(expected), `real DB: seed form schema must include field ${expected}`);
  }
  // Backfill: a lead with campaign_id null gets stamped on re-seed, and
  // its encrypted blob is untouched.
  const blob = encrypt(SAMPLE_ANSWERS);
  await q(
    'insert into public.leads (id, created_at, idempotency_hash, encrypted) values ($1, now(), $2, $3)',
    ['int-backfill-1', `int-backfill-${randomUUID()}`, blob],
  );
  const before = await q("select encrypted from public.leads where id = 'int-backfill-1'");
  await applyFile(seedFile);
  const after = await q(
    `select l.campaign_id, c.slug, l.encrypted from public.leads l
     join public.campaigns c on c.id = l.campaign_id where l.id = 'int-backfill-1'`,
  );
  assert.equal(after.rows[0].slug, 'original', 'real DB: historical lead must backfill to original');
  assert.deepEqual(after.rows[0].encrypted, before.rows[0].encrypted, 'real DB: backfill must not re-encrypt');
  console.log('real DB: seed verified — original campaign published, form v1 fields present, backfill without re-encryption');
});

test('real DB: encryption compatibility with the existing AES-256-GCM code', async () => {
  const blob = encrypt(SAMPLE_ANSWERS);
  const hash = `int-enc-${randomUUID()}`;
  await q(
    'insert into public.leads (id, created_at, idempotency_hash, encrypted) values ($1, now(), $2, $3)',
    ['int-enc-1', hash, blob],
  );
  const { rows } = await q('select encrypted from public.leads where id = $1', ['int-enc-1']);
  assert.deepEqual(decrypt(rows[0].encrypted), SAMPLE_ANSWERS);
  console.log('real DB: encrypt -> store -> read -> decrypt round-trips with lib/server-api.js');
});

test('real DB: multi-table write is atomic (transaction rollback)', async () => {
  const campId = randomUUID();
  await q('begin');
  try {
    await q('insert into public.campaigns (id, slug, name) values ($1, $2, $3)', [campId, 'int-tx', 'Tx']);
    await q('insert into public.landing_pages (campaign_id) values ($1)', [campId]);
    await q(
      'insert into public.leads (id, created_at, idempotency_hash, encrypted, campaign_id) values ($1, now(), $2, $3, $4)',
      ['int-tx-lead', `int-tx-${randomUUID()}`, encrypt(SAMPLE_ANSWERS), campId],
    );
    throw new Error('simulated failure — roll back');
  } catch (error) {
    if (error.message !== 'simulated failure — roll back') throw error;
    await q('rollback');
  }
  const camp = await q('select count(*)::int as c from public.campaigns where id = $1', [campId]);
  const page = await q('select count(*)::int as c from public.landing_pages where campaign_id = $1', [campId]);
  const lead = await q("select count(*)::int as c from public.leads where id = 'int-tx-lead'");
  assert.equal(camp.rows[0].c, 0, 'real DB: rolled-back campaign must not exist');
  assert.equal(page.rows[0].c, 0, 'real DB: rolled-back landing page must not exist');
  assert.equal(lead.rows[0].c, 0, 'real DB: rolled-back lead must not exist');
  console.log('real DB: transaction rollback leaves no partial rows');
});

test('real DB: concurrent duplicate submits — one row wins', async () => {
  const hash = `int-conc-${randomUUID()}`;
  const pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
  try {
    const attempts = Array.from({ length: 5 }, (_, i) =>
      pool.query(
        'insert into public.leads (id, created_at, idempotency_hash, encrypted) values ($1, now(), $2, $3)',
        [`int-conc-${i}`, hash, encrypt(SAMPLE_ANSWERS)],
      ));
    const results = await Promise.allSettled(attempts);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    assert.equal(won.length, 1, 'real DB: exactly one concurrent insert must win');
    assert.equal(lost.length, 4, 'real DB: the other four must fail');
    for (const l of lost) assert.equal(l.reason.code, '23505', 'real DB: losers must fail on the unique constraint');
    const { rows } = await q('select count(*)::int as c from public.leads where idempotency_hash = $1', [hash]);
    assert.equal(rows[0].c, 1, 'real DB: exactly one row stored for the hash');
    console.log('real DB: 5 parallel inserts with one idempotency_hash -> 1 row, 4 unique violations');
  } finally {
    await pool.end();
  }
});

test('real DB: RLS per role (anon gets nothing)', async (t) => {
  const colCount = await authUsersColumnCount();
  if (colCount !== 1) {
    t.skip('real DB: auth.users is not the one-column stub — RLS role simulation needs plain Postgres, not Supabase Auth; skipping.');
    console.log('real DB: RLS role tests SKIPPED — auth.users is not the plain-Postgres stub (Supabase Auth present).');
    return;
  }
  // TEST-ONLY auth.uid(): read the subject from request.jwt.claims, the
  // same setting Supabase's auth.uid() reads. Installed only on the
  // plain-Postgres stub; never on real Supabase Auth.
  await q(`create or replace function auth.uid() returns uuid language sql stable as $$
    select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
  $$`);

  // Test users + leads (written as the migration owner, bypassing RLS).
  for (const [id, role] of [[OWNER_ID, 'owner'], [AGENT_ID, 'sales_agent'], [ANALYST_ID, 'analyst']]) {
    await q('insert into auth.users (id) values ($1) on conflict (id) do nothing', [id]);
    await q(
      `insert into public.profiles (id, email, role) values ($1, $2, $3)
       on conflict (id) do update set role = excluded.role`,
      [id, `${role}@int.test`, role],
    );
  }
  const camp = await q("select id from public.campaigns where slug = 'original'");
  const campId = camp.rows[0].id;
  await q(
    `insert into public.leads (id, created_at, idempotency_hash, encrypted, campaign_id, assigned_to)
     values ('int-rls-1', now(), $1, $2, $3, $4)
     on conflict (id) do nothing`,
    [`int-rls-${randomUUID()}`, encrypt(SAMPLE_ANSWERS), campId, AGENT_ID],
  );
  await q(
    `insert into public.leads (id, created_at, idempotency_hash, encrypted, campaign_id)
     values ('int-rls-2', now(), $1, $2, $3)
     on conflict (id) do nothing`,
    [`int-rls-${randomUUID()}`, encrypt(SAMPLE_ANSWERS), campId],
  );

  // anon: no grant anywhere -> the query is denied outright (42501).
  // (A zero-row result would also prove "sees nothing" on a table where
  // anon held a grant; here it holds none, so 42501 is the expected
  // behaviour on real Postgres. The old assertion expected 0 rows,
  // which real Postgres never returns for a role with no grant —
  // caught by the PGlite suite, which sees 42501 on all 16 tables.)
  let anonDenied = false;
  try {
    await asRole('anon', null, async () => {
      await q('select count(*)::int as c from public.leads');
    });
  } catch (error) {
    assert.equal(error.code, '42501', 'real DB: anon must be denied (42501) or see zero leads');
    anonDenied = true;
  }
  if (!anonDenied) {
    const anonCount = await asRole('anon', null, async () => {
      const { rows } = await q('select count(*)::int as c from public.leads');
      return rows[0].c;
    });
    assert.equal(anonCount, 0, 'real DB: anon must see zero leads');
  }

  // authenticated with no profile row -> role is null -> sees nothing.
  const noProfile = await asRole('authenticated', randomUUID(), async () => {
    const { rows } = await q('select count(*)::int as c from public.leads');
    return rows[0].c;
  });
  assert.equal(noProfile, 0, 'real DB: authenticated user without a profile must see zero leads');

  // owner sees both test leads; sales_agent sees only the assigned one;
  // analyst (read-only) sees both.
  const ownerSees = await asRole('authenticated', OWNER_ID, async () => {
    const { rows } = await q("select id from public.leads where id in ('int-rls-1','int-rls-2') order by id");
    return rows.map((r) => r.id);
  });
  assert.deepEqual(ownerSees, ['int-rls-1', 'int-rls-2'], 'real DB: owner must see all leads');
  const agentSees = await asRole('authenticated', AGENT_ID, async () => {
    const { rows } = await q("select id from public.leads where id in ('int-rls-1','int-rls-2') order by id");
    return rows.map((r) => r.id);
  });
  assert.deepEqual(agentSees, ['int-rls-1'], 'real DB: sales_agent must see only assigned leads');
  const selfPromotion = await asRole('authenticated', AGENT_ID, async () => {
    const { rowCount } = await q("update public.profiles set role = 'owner' where id = $1", [AGENT_ID]);
    return rowCount;
  });
  assert.equal(selfPromotion, 0, 'real DB: a sales agent must not promote their own profile to owner');
  const analystSees = await asRole('authenticated', ANALYST_ID, async () => {
    const { rows } = await q("select id from public.leads where id in ('int-rls-1','int-rls-2') order by id");
    return rows.map((r) => r.id);
  });
  assert.deepEqual(analystSees, ['int-rls-1', 'int-rls-2'], 'real DB: analyst must see all leads (read-only)');

  // Role helper resolves through the JWT subject.
  const role = await asRole('authenticated', OWNER_ID, async () => {
    const { rows } = await q('select public.current_profile_role() as role');
    return rows[0].role;
  });
  assert.equal(role, 'owner', 'real DB: current_profile_role() must return the caller role');

  // sales_agent cannot update a lead that is not assigned to them.
  const updated = await asRole('authenticated', AGENT_ID, async () => {
    const { rowCount } = await q("update public.leads set status = 'contacted' where id = 'int-rls-2'");
    return rowCount;
  });
  assert.equal(updated, 0, 'real DB: sales_agent must not update an unassigned lead');
  console.log('real DB: RLS verified — anon 0 rows, no-profile 0 rows, owner all, agent own only, analyst all, agent cannot update unassigned');
});

test('real DB: cleanup test rows', async () => {
  await q("delete from public.leads where id like 'int-%'");
  await q("delete from public.campaigns where slug in ('int-tx')");
  await q('delete from public.profiles where id in ($1, $2, $3)', [OWNER_ID, AGENT_ID, ANALYST_ID]);
  await q('delete from auth.users where id in ($1, $2, $3)', [OWNER_ID, AGENT_ID, ANALYST_ID]);
  console.log('real DB: test rows cleaned up (migration + seed rows remain)');
});
