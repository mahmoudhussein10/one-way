// scripts/run-tests.mjs — aggregate test runner.
//
// Runs every plain-node test suite in `npm test` and reports ALL failures
// instead of stopping at the first one. The previous `&&` chain in
// package.json hid later suites: when store.test.mjs failed (F4),
// security-phase5.test.mjs never ran under `npm test` at all. This runner
// changes reporting only — every suite still runs exactly as before
// (`node <suite>`), and the process exits non-zero if any suite fails.
//
// Base: remote tip origin/feature/centralized-platform 7852f88
// (2026-11-30). The suite list below enumerates ALL runnable plain-node
// test files present on that tip, verified 2026-12-11 (round 3): the 9
// files the old `&&` chain ran, plus mvp/router/gateway/admin-login,
// each run standalone via `node <file>` with exit 0 and no live-network
// dependency. admin-login.test.mjs is assert-based (no node:test runner)
// — it still qualifies: it runs via `node <file>` and exits non-zero on
// failure. NOT included here (separate npm scripts, unchanged):
// migration.simulated.test.mjs (`test:simulated`, pg-mem), integration
// test files (`test:integration`, `test:integration:pglite` — real-DB
// only), and the live scripts scripts/e2e-local.mjs, scripts/e2e-rest.mjs,
// scripts/qa-live-probe.mjs (`test:e2e`, `test:rest`, `test:probe`).
import { spawnSync } from 'node:child_process';

const suites = [
  'eligibility.test.mjs',
  'meta-pixel-config.test.mjs',
  'tracking.test.mjs',
  'security-fixes.test.mjs',
  'campaign-engine.test.mjs',
  'admin-hub.test.mjs',
  'analytics.test.mjs',
  'store.test.mjs',
  'security-phase5.test.mjs',
  'mvp.test.mjs',
  'router.test.mjs',
  'gateway.test.mjs',
  'admin-login.test.mjs',
];

const failures = [];
for (const suite of suites) {
  const result = spawnSync(process.execPath, [suite], { stdio: 'inherit' });
  const ok = result.status === 0;
  console.log(`[run-tests] ${suite}: ${ok ? 'PASS' : `FAIL (exit ${result.status})`}`);
  if (!ok) failures.push(`${suite} (exit ${result.status})`);
}

console.log(`[run-tests] ${suites.length - failures.length}/${suites.length} suites passed.`);
if (failures.length > 0) {
  console.log(`[run-tests] FAILING SUITES: ${failures.join(', ')}`);
  process.exitCode = 1;
}
