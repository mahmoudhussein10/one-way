// integration-pglite.test.mjs — REAL (PGlite) database integration tests.
//
// REAL (PGlite): this suite runs the ACTUAL migration files against
// PGlite (@electric-sql/pglite) — real PostgreSQL compiled to WASM and
// run in-process. It is genuine Postgres code (not an emulation like
// pg-mem), so it validates real SQL, constraints, transactions, and RLS
// enforcement. It is NOT a mock of Postgres behavior.
//
// HONEST CAVEATS — read before quoting these results:
// * PGlite does NOT validate Supabase Auth end-to-end. There is no Auth
//   server and no JWT issuance here. The RLS role checks below install
//   the same TEST-ONLY auth.uid() override that integration.test.mjs
//   uses (it reads the JWT subject from `request.jwt.claims`, the same
//   setting Supabase's own auth.uid() reads) — but only on the
//   one-column auth.users STUB the migration creates on plain Postgres.
//   The real signup/login/JWT flow still needs Docker-Supabase (or the
//   owner's apt/Docker decision); see docs/implementation-log.md.
// * PGlite is a single in-process connection: parallel queries are
//   serialized internally. The concurrency tests below prove the UNIQUE
//   constraints enforce exactly-one-winner, NOT true multi-connection
//   race behavior. True multi-connection concurrency still needs a
//   server Postgres (Docker/apt).
// * This suite NEVER touches a hosted project or production data. It
//   runs against a fresh in-memory PGlite instance per run, created and
//   discarded by this file.
//
// Counts from this suite are REAL (PGlite) counts. They are reported
// separately from the SIMULATED suite (npm run test:simulated, pg-mem)
// and from integration.test.mjs (real server Postgres, SKIPs without
// DATABASE_URL). Never merge the counts.
//
// Run: npm run test:integration:pglite

import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';

console.log(
  'REAL (PGlite) integration suite — real PostgreSQL (WASM). ' +
  'Validates migrations, RLS, encryption, transactions, constraints. ' +
  'Does NOT validate Supabase Auth end-to-end (no JWT/Auth server).',
);

const root = join(dirname(fileURLToPath(import.meta.url)));
const migrationFiles = readdirSync(join(root, 'supabase', 'migrations'))
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => join(root, 'supabase', 'migrations', name));
const seedFile = join(root, 'supabase', 'seed.sql');

// Test encryption key: a fresh random key, never a production key.
process.env.LEADS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
const { encrypt, decrypt } = await import('./lib/server-api.js');
const { phoneHash, normalizePhone } = await import('./lib/phone-lookup.js');
const PHONE_SECRET = randomBytes(32).toString('base64');

const db = new PGlite();
test.after(async () => { await db.close(); });

const q = (text, params) => db.query(text, params);

async function applyFile(path) {
  await db.exec(readFileSync(path, 'utf8'));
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

// Anon must see nothing on a table: either the query is denied outright
// (42501 — anon holds no grant, the expected case for every table here)
// or it returns zero rows (deny-by-policy). Anything else is a leak.
async function assertAnonSeesNothing(table) {
  try {
    const { rows } = await asRole('anon', null, async () => {
      const res = await q(`select count(*)::int as c from public.${table}`);
      return res.rows;
    });
    assert.equal(rows[0].c, 0, `REAL (PGlite): anon must see zero rows on ${table}`);
    return 'empty';
  } catch (error) {
    assert.equal(error.code, '42501', `REAL (PGlite): anon on ${table} must be denied (42501) or empty, got ${error.code}: ${error.message}`);
    return 'denied';
  }
}

const OWNER_ID = randomUUID();
const AGENT_ID = randomUUID();
const ANALYST_ID = randomUUID();
const BUYER_ID = randomUUID();
const SAMPLE_ANSWERS = {
  name: 'اختبار التكامل',
  phone: '01012345678',
  workType: 'shop',
  workAddress: 'القاهرة',
  creditHistory: 'regular',
};

const ALL_TABLES = [
  'profiles', 'campaigns', 'landing_pages', 'landing_page_versions',
  'form_schemas', 'form_schema_versions', 'leads', 'lead_events',
  'lead_notes', 'lead_tags', 'lead_tag_links', 'scoring_rules',
  'ad_spend', 'admin_sessions', 'audit_log', 'settings',
];

test('REAL (PGlite): migration files apply from disk and are idempotent', async () => {
  for (const file of migrationFiles) await applyFile(file);
  await applyFile(seedFile);
  // Second application must succeed (IF NOT EXISTS / guarded DO blocks).
  for (const file of migrationFiles) await applyFile(file);
  await applyFile(seedFile);
  const { rows } = await q(
    `select table_name from information_schema.tables
     where table_schema = 'public' and table_type = 'BASE TABLE'`,
  );
  const names = rows.map((r) => r.table_name).sort();
  assert.deepEqual(names, [...ALL_TABLES].sort(), 'REAL (PGlite): all 16 platform tables must exist after migration');
  const rls = await q(
    `select count(*)::int as c from pg_class
     where relnamespace = 'public'::regnamespace and relrowsecurity`,
  );
  assert.equal(rls.rows[0].c, 16, 'REAL (PGlite): RLS must be enabled on all 16 tables');
  const policies = await q("select count(*)::int as c from pg_policies where schemaname = 'public'");
  assert.equal(policies.rows[0].c, 32, 'REAL (PGlite): 32 RLS policies must exist (30 in 001 + 2 in 002)');
  const uuid = await q('select gen_random_uuid() as id');
  assert.ok(uuid.rows[0].id, 'REAL (PGlite): gen_random_uuid() must work');
  console.log('REAL (PGlite): migrations + seed applied twice (idempotent); 16 tables, RLS on 16, 32 policies');
});

test('REAL (PGlite): seed creates the original campaign and backfills leads', async () => {
  const camp = await q("select slug, name, status, platform from public.campaigns where slug = 'original'");
  assert.equal(camp.rows.length, 1, 'REAL (PGlite): original campaign must exist');
  assert.equal(camp.rows[0].status, 'published');
  assert.equal(camp.rows[0].platform, 'meta');
  const fields = await q(
    `select fs.fields from public.form_schemas fs
     join public.campaigns c on c.id = fs.campaign_id
     where c.slug = 'original' and fs.version = 1`,
  );
  const names = fields.rows[0].fields.map((f) => f.name);
  for (const expected of ['name', 'phone', 'workType', 'workAddress', 'creditHistory', 'consent']) {
    assert.ok(names.includes(expected), `REAL (PGlite): seed form schema must include field ${expected}`);
  }
  // Backfill: a lead with campaign_id null gets stamped on re-seed, and
  // its encrypted blob is untouched.
  const blob = encrypt(SAMPLE_ANSWERS);
  await q(
    'insert into public.leads (id, created_at, idempotency_hash, encrypted) values ($1, now(), $2, $3)',
    ['pglite-backfill-1', `pglite-backfill-${randomUUID()}`, blob],
  );
  const before = await q("select encrypted from public.leads where id = 'pglite-backfill-1'");
  await applyFile(seedFile);
  const after = await q(
    `select l.campaign_id, c.slug, l.encrypted from public.leads l
     join public.campaigns c on c.id = l.campaign_id where l.id = 'pglite-backfill-1'`,
  );
  assert.equal(after.rows[0].slug, 'original', 'REAL (PGlite): historical lead must backfill to original');
  assert.deepEqual(after.rows[0].encrypted, before.rows[0].encrypted, 'REAL (PGlite): backfill must not re-encrypt');
  console.log('REAL (PGlite): seed verified — original campaign published, form v1 fields present, backfill without re-encryption');
});

test('REAL (PGlite): encryption compatibility — hybrid lead row round-trips', async () => {
  const blob = encrypt(SAMPLE_ANSWERS);
  const hash = `pglite-enc-${randomUUID()}`;
  const camp = await q("select id from public.campaigns where slug = 'original'");
  const campId = camp.rows[0].id;
  const lookup = phoneHash(normalizePhone(SAMPLE_ANSWERS.phone), PHONE_SECRET);
  await q(
    `insert into public.leads
       (id, created_at, idempotency_hash, encrypted, campaign_id, phone_hash,
        attribution, form_schema_version, status, score)
     values ($1, now(), $2, $3, $4, $5, $6, $7, 'new', 0)`,
    [ 'pglite-enc-1', hash, blob, campId, lookup,
      { utm_source: 'meta', utm_campaign: 'original', fbclid: 'test-fbclid' }, 1 ],
  );
  const { rows } = await q(
    'select encrypted, campaign_id, phone_hash, attribution, form_schema_version, status from public.leads where id = $1',
    ['pglite-enc-1'],
  );
  assert.deepEqual(decrypt(rows[0].encrypted), SAMPLE_ANSWERS, 'REAL (PGlite): decrypted payload must equal the original answers');
  assert.equal(rows[0].campaign_id, campId, 'REAL (PGlite): metadata campaign_id must survive the round-trip');
  assert.equal(rows[0].phone_hash, lookup, 'REAL (PGlite): HMAC phone_hash must survive the round-trip');
  assert.equal(rows[0].attribution.utm_source, 'meta', 'REAL (PGlite): attribution metadata must survive the round-trip');
  assert.equal(rows[0].form_schema_version, 1, 'REAL (PGlite): form_schema_version must survive the round-trip');
  assert.equal(rows[0].status, 'new', 'REAL (PGlite): status default must survive the round-trip');
  console.log('REAL (PGlite): encrypt -> store (blob + metadata) -> read -> decrypt round-trips with lib/server-api.js');
});

test('REAL (PGlite): multi-table write is atomic (transaction rollback + commit)', async () => {
  const campId = randomUUID();
  await q('begin');
  try {
    await q('insert into public.campaigns (id, slug, name) values ($1, $2, $3)', [campId, 'pglite-tx', 'Tx']);
    await q('insert into public.landing_pages (campaign_id) values ($1)', [campId]);
    await q(
      'insert into public.leads (id, created_at, idempotency_hash, encrypted, campaign_id) values ($1, now(), $2, $3, $4)',
      ['pglite-tx-lead', `pglite-tx-${randomUUID()}`, encrypt(SAMPLE_ANSWERS), campId],
    );
    throw new Error('simulated failure — roll back');
  } catch (error) {
    if (error.message !== 'simulated failure — roll back') throw error;
    await q('rollback');
  }
  const camp = await q('select count(*)::int as c from public.campaigns where id = $1', [campId]);
  const page = await q('select count(*)::int as c from public.landing_pages where campaign_id = $1', [campId]);
  const lead = await q("select count(*)::int as c from public.leads where id = 'pglite-tx-lead'");
  assert.equal(camp.rows[0].c, 0, 'REAL (PGlite): rolled-back campaign must not exist');
  assert.equal(page.rows[0].c, 0, 'REAL (PGlite): rolled-back landing page must not exist');
  assert.equal(lead.rows[0].c, 0, 'REAL (PGlite): rolled-back lead must not exist');

  // Commit path: the same three rows must persist together.
  const campId2 = randomUUID();
  await q('begin');
  await q('insert into public.campaigns (id, slug, name) values ($1, $2, $3)', [campId2, 'pglite-tx-commit', 'Tx Commit']);
  await q('insert into public.landing_pages (campaign_id) values ($1)', [campId2]);
  await q(
    'insert into public.leads (id, created_at, idempotency_hash, encrypted, campaign_id) values ($1, now(), $2, $3, $4)',
    ['pglite-tx-lead-commit', `pglite-tx-commit-${randomUUID()}`, encrypt(SAMPLE_ANSWERS), campId2],
  );
  await q('commit');
  const kept = await q(
    `select (select count(*)::int from public.campaigns where id = $1) as c,
            (select count(*)::int from public.landing_pages where campaign_id = $1) as p,
            (select count(*)::int from public.leads where id = 'pglite-tx-lead-commit') as l`,
    [campId2],
  );
  assert.deepEqual(
    [kept.rows[0].c, kept.rows[0].p, kept.rows[0].l], [1, 1, 1],
    'REAL (PGlite): committed multi-table write must persist all three rows',
  );
  console.log('REAL (PGlite): transaction rollback leaves no partial rows; committed write persists all rows');
});

test('REAL (PGlite): concurrent duplicate submits — one row wins', async () => {
  const hash = `pglite-conc-${randomUUID()}`;
  const attempts = Array.from({ length: 5 }, (_, i) =>
    q(
      'insert into public.leads (id, created_at, idempotency_hash, encrypted) values ($1, now(), $2, $3)',
      [`pglite-conc-${i}`, hash, encrypt(SAMPLE_ANSWERS)],
    ));
  const results = await Promise.allSettled(attempts);
  const won = results.filter((r) => r.status === 'fulfilled');
  const lost = results.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1, 'REAL (PGlite): exactly one concurrent insert must win');
  assert.equal(lost.length, 4, 'REAL (PGlite): the other four must fail');
  for (const l of lost) assert.equal(l.reason.code, '23505', 'REAL (PGlite): losers must fail on the unique constraint');
  const { rows } = await q('select count(*)::int as c from public.leads where idempotency_hash = $1', [hash]);
  assert.equal(rows[0].c, 1, 'REAL (PGlite): exactly one row stored for the hash');
  console.log('REAL (PGlite): 5 parallel inserts with one idempotency_hash -> 1 row, 4 unique violations (constraint proven; PGlite serializes one connection, so this is not a multi-connection race test)');
});

test('REAL (PGlite): concurrent duplicate campaign slugs — one wins', async () => {
  const attempts = Array.from({ length: 5 }, () =>
    q('insert into public.campaigns (slug, name) values ($1, $2)', ['pglite-dup-slug', 'Dup Slug']));
  const results = await Promise.allSettled(attempts);
  const won = results.filter((r) => r.status === 'fulfilled');
  const lost = results.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1, 'REAL (PGlite): exactly one concurrent campaign insert must win');
  assert.equal(lost.length, 4, 'REAL (PGlite): the other four must fail');
  for (const l of lost) assert.equal(l.reason.code, '23505', 'REAL (PGlite): losers must fail on the slug unique constraint');
  const { rows } = await q("select count(*)::int as c from public.campaigns where slug = 'pglite-dup-slug'");
  assert.equal(rows[0].c, 1, 'REAL (PGlite): exactly one campaign stored for the slug');
  console.log('REAL (PGlite): 5 parallel inserts with one slug -> 1 row, 4 unique violations (same single-connection caveat as the idempotency test)');
});

test('REAL (PGlite): RLS per role — anon gets nothing, staff see only their scope', async (t) => {
  const colCount = await authUsersColumnCount();
  if (colCount !== 1) {
    t.skip('REAL (PGlite): auth.users is not the one-column stub — RLS role simulation needs plain Postgres, not Supabase Auth; skipping.');
    console.log('REAL (PGlite): RLS role tests SKIPPED — auth.users is not the plain-Postgres stub (Supabase Auth present).');
    return;
  }
  // TEST-ONLY auth.uid(): read the subject from request.jwt.claims, the
  // same setting Supabase's auth.uid() reads. Installed only on the
  // plain-Postgres stub; never on real Supabase Auth. This does NOT
  // validate the Supabase Auth end-to-end flow (signup/login/JWT).
  await q(`create or replace function auth.uid() returns uuid language sql stable as $$
    select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
  $$`);

  // Test users + campaign + leads (written as the migration superuser, bypassing RLS).
  for (const [id, role] of [[OWNER_ID, 'owner'], [AGENT_ID, 'sales_agent'], [ANALYST_ID, 'analyst'], [BUYER_ID, 'media_buyer']]) {
    await q('insert into auth.users (id) values ($1) on conflict (id) do nothing', [id]);
    await q(
      `insert into public.profiles (id, email, role) values ($1, $2, $3)
       on conflict (id) do update set role = excluded.role`,
      [id, `${role}@pglite.test`, role],
    );
  }
  const camp = await q("select id from public.campaigns where slug = 'original'");
  const campId = camp.rows[0].id;
  const buyerCamp = await q(
    "insert into public.campaigns (slug, name, created_by) values ('pglite-buyer-camp', 'Buyer Camp', $1) returning id",
    [BUYER_ID],
  );
  const buyerCampId = buyerCamp.rows[0].id;
  for (const [id, cId, assignee] of [
    ['pglite-rls-1', campId, AGENT_ID],
    ['pglite-rls-2', campId, null],
    ['pglite-rls-3', buyerCampId, null],
  ]) {
    await q(
      `insert into public.leads (id, created_at, idempotency_hash, encrypted, campaign_id, assigned_to)
       values ($1, now(), $2, $3, $4, $5) on conflict (id) do nothing`,
      [id, `pglite-rls-${randomUUID()}`, encrypt(SAMPLE_ANSWERS), cId, assignee],
    );
  }

  // anon: no grant anywhere -> denied (42501) or zero rows, on EVERY table.
  const outcomes = {};
  for (const table of ALL_TABLES) outcomes[table] = await assertAnonSeesNothing(table);
  const denied = Object.values(outcomes).filter((o) => o === 'denied').length;
  const empty = Object.values(outcomes).filter((o) => o === 'empty').length;
  assert.equal(denied + empty, 16, 'REAL (PGlite): anon must see nothing on all 16 tables');
  console.log(`REAL (PGlite): anon sees nothing on 16/16 tables (${denied} denied 42501, ${empty} empty)`);

  // authenticated with no profile row -> role is null -> sees nothing.
  const noProfile = await asRole('authenticated', randomUUID(), async () => {
    const { rows } = await q('select count(*)::int as c from public.leads');
    return rows[0].c;
  });
  assert.equal(noProfile, 0, 'REAL (PGlite): authenticated user without a profile must see zero leads');

  // owner sees all three test leads; sales_agent sees only the assigned
  // one; analyst sees all three; media_buyer sees only the lead of the
  // campaign they created.
  const seen = async (sub) => asRole('authenticated', sub, async () => {
    const { rows } = await q("select id from public.leads where id in ('pglite-rls-1','pglite-rls-2','pglite-rls-3') order by id");
    return rows.map((r) => r.id);
  });
  assert.deepEqual(await seen(OWNER_ID), ['pglite-rls-1', 'pglite-rls-2', 'pglite-rls-3'], 'REAL (PGlite): owner must see all leads');
  assert.deepEqual(await seen(AGENT_ID), ['pglite-rls-1'], 'REAL (PGlite): sales_agent must see only assigned leads');
  assert.deepEqual(await seen(ANALYST_ID), ['pglite-rls-1', 'pglite-rls-2', 'pglite-rls-3'], 'REAL (PGlite): analyst must see all leads (read-only)');
  assert.deepEqual(await seen(BUYER_ID), ['pglite-rls-3'], 'REAL (PGlite): media_buyer must see only leads of campaigns they created');

  // Campaign visibility follows the same scope: buyer sees only their own.
  const buyerCamps = await asRole('authenticated', BUYER_ID, async () => {
    const { rows } = await q("select slug from public.campaigns where slug in ('original', 'pglite-buyer-camp') order by slug");
    return rows.map((r) => r.slug);
  });
  assert.deepEqual(buyerCamps, ['pglite-buyer-camp'], 'REAL (PGlite): media_buyer must see only their own campaigns');

  // Role helper resolves through the JWT subject.
  const role = await asRole('authenticated', OWNER_ID, async () => {
    const { rows } = await q('select public.current_profile_role() as role');
    return rows[0].role;
  });
  assert.equal(role, 'owner', 'REAL (PGlite): current_profile_role() must return the caller role');

  // sales_agent cannot update a lead that is not assigned to them, but
  // can update their assigned lead (rolled back by asRole).
  const deniedUpdate = await asRole('authenticated', AGENT_ID, async () => {
    const { rowCount } = await q("update public.leads set status = 'contacted' where id = 'pglite-rls-2'");
    return rowCount;
  });
  assert.equal(deniedUpdate, 0, 'REAL (PGlite): sales_agent must not update an unassigned lead');
  const allowedUpdate = await asRole('authenticated', AGENT_ID, async () => {
    const { rowCount } = await q("update public.leads set status = 'contacted' where id = 'pglite-rls-1'");
    return rowCount;
  });
  assert.equal(allowedUpdate, 1, 'REAL (PGlite): sales_agent must be able to update their assigned lead');
  const selfPromotion = await asRole('authenticated', AGENT_ID, async () => {
    const { rowCount } = await q("update public.profiles set role = 'owner' where id = $1", [AGENT_ID]);
    return rowCount;
  });
  assert.equal(selfPromotion, 0, 'REAL (PGlite): sales_agent must not promote themselves to owner');
  console.log('REAL (PGlite): RLS verified — anon 0, no-profile 0, owner all, agent own only, analyst all, buyer own-campaign only, agent cannot update unassigned');
});

test('REAL (PGlite): service_role has full access (Supabase BYPASSRLS parity)', async () => {
  // Supabase grants service_role BYPASSRLS, so the API (secret key) can
  // read/write every table. On plain Postgres the migration must create
  // the role with the same attribute; otherwise RLS blocks it (no policy
  // names service_role) and the API cannot function.
  const before = await asRole('service_role', null, async () => {
    const { rows } = await q("select count(*)::int as c from public.leads where id like 'pglite-%'");
    return rows[0].c;
  });
  assert.ok(before > 0, 'REAL (PGlite): service_role must be able to read leads (BYPASSRLS)');
  const roundTrip = await asRole('service_role', null, async () => {
    const { rowCount } = await q(
      `insert into public.settings (key, value) values ('pglite-svc-check', '{"ok":true}')
       on conflict (key) do update set value = excluded.value`,
    );
    const { rows } = await q("select value from public.settings where key = 'pglite-svc-check'");
    return { rowCount, value: rows[0]?.value };
  });
  assert.equal(roundTrip.rowCount, 1, 'REAL (PGlite): service_role must be able to write settings');
  assert.deepEqual(roundTrip.value, { ok: true }, 'REAL (PGlite): service_role must be able to read back what it wrote');
  console.log('REAL (PGlite): service_role full access verified (reads leads, writes + reads settings)');
});

test('REAL (PGlite): cleanup test rows', async () => {
  await q("delete from public.leads where id like 'pglite-%'");
  await q("delete from public.campaigns where slug in ('pglite-tx', 'pglite-tx-commit', 'pglite-dup-slug', 'pglite-buyer-camp')");
  await q("delete from public.settings where key = 'pglite-svc-check'");
  await q('delete from public.profiles where id in ($1, $2, $3, $4)', [OWNER_ID, AGENT_ID, ANALYST_ID, BUYER_ID]);
  await q('delete from auth.users where id in ($1, $2, $3, $4)', [OWNER_ID, AGENT_ID, ANALYST_ID, BUYER_ID]);
  console.log('REAL (PGlite): test rows cleaned up (migration + seed rows remain)');
});
