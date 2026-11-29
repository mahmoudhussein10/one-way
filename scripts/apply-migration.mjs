// apply-migration.mjs — apply supabase/migrations/*.sql to a real Postgres.
//
// Usage:
//   DATABASE_URL=postgres://user:pass@host:5432/db node scripts/apply-migration.mjs
//   node scripts/apply-migration.mjs --url postgres://... [--file supabase/migrations/001_platform.sql]
//   node scripts/apply-migration.mjs --file supabase/seed.sql   (uses DATABASE_URL)
//
// Behaviour:
// * Applies every supabase/migrations/*.sql file in filename order
//   (or only --file when given), via the `psql` CLI with ON_ERROR_STOP=1,
//   so a failed statement aborts that file instead of silently continuing.
// * If `psql` is not installed, exits non-zero with a clear message: real
//   database execution needs the PostgreSQL client, which requires the
//   owner-approved apt install (see docs/implementation-log.md). It never
//   pretends success.
// * Credentials come only from DATABASE_URL / --url. Nothing is hardcoded.
// * The seed file (supabase/seed.sql) is NOT applied by default; pass it
//   explicitly with --file after the migration, or run it separately.

import { spawnSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = join(root, 'supabase', 'migrations');

function parseArgs(argv) {
  const out = { url: null, file: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) out.url = argv[++i];
    else if (argv[i].startsWith('--url=')) out.url = argv[i].slice('--url='.length);
    else if (argv[i] === '--file' && argv[i + 1]) out.file = argv[++i];
    else if (argv[i].startsWith('--file=')) out.file = argv[i].slice('--file='.length);
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node scripts/apply-migration.mjs [--url <DATABASE_URL>] [--file <sql-file>]');
      console.log('  DATABASE_URL env var is used when --url is not given.');
      console.log('  Without --file, applies all supabase/migrations/*.sql in order.');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${argv[i]}`);
      process.exit(2);
    }
  }
  return out;
}

function psqlAvailable() {
  const probe = spawnSync('psql', ['--version'], { encoding: 'utf8' });
  return probe.status === 0;
}

const { url, file } = parseArgs(process.argv.slice(2));
const databaseUrl = url || process.env.DATABASE_URL || '';

if (!databaseUrl) {
  console.error('ERROR: no database URL. Set DATABASE_URL or pass --url <postgres-url>.');
  console.error('No credentials are hardcoded; the URL must be supplied by the operator.');
  process.exit(2);
}

let files;
if (file) {
  const target = resolve(root, file);
  if (!existsSync(target)) {
    console.error(`ERROR: file not found: ${target}`);
    process.exit(2);
  }
  files = [target];
} else {
  if (!existsSync(migrationsDir)) {
    console.error(`ERROR: migrations directory not found: ${migrationsDir}`);
    process.exit(2);
  }
  files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => join(migrationsDir, name));
  if (files.length === 0) {
    console.error(`ERROR: no .sql files in ${migrationsDir}`);
    process.exit(2);
  }
}

if (!psqlAvailable()) {
  console.error('ERROR: `psql` is not installed on this machine, so the migration was NOT applied.');
  console.error('Real-database execution needs the PostgreSQL client, which requires the');
  console.error('owner-approved apt install (postgresql-client) — see docs/implementation-log.md');
  console.error('(section "Real-database investigation"). Do NOT present simulated (pg-mem)');
  console.error('results as database validation. Ask the owner to approve the install,');
  console.error('then re-run this script.');
  process.exit(3);
}

for (const sqlFile of files) {
  console.log(`Applying ${sqlFile} ...`);
  const result = spawnSync(
    'psql',
    ['-v', 'ON_ERROR_STOP=1', '-q', '-f', sqlFile],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PGDATABASE: databaseUrl } },
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) {
    console.error(`ERROR: psql failed applying ${sqlFile} (exit ${result.status}). Aborting.`);
    process.exit(result.status || 1);
  }
  console.log(`OK: ${sqlFile}`);
}
console.log('All migrations applied.');
