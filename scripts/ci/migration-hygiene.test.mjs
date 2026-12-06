// node --test scripts/ci/migration-hygiene.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkMigrations, destructiveStatements, versionKey } from './migration-hygiene.mjs';

const base = [
  '20251001_baseline_schema.sql',
  '20260715i_sync_rls_policies_across_environments.sql',
  '20261204150000_wallet_one_settlement_per_bounty.sql',
];
const run = (added, sql = 'select 1;', extraHead = []) =>
  checkMigrations({
    baseFiles: base,
    headFiles: [...base, ...extraHead, ...added],
    changes: added.map((file) => ({ status: 'A', file })),
    readHead: () => sql,
  });

test('a well-formed, newer migration passes', () => {
  const r = run(['20261206120000_wallet_velocity_five_topups.sql']);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.baseMax, '20261204150000');
});

test('a letter-suffixed or short name is rejected', () => {
  assert.equal(run(['20261207b_fix.sql']).errors.length, 1);
  assert.equal(run(['20261207_fix.sql']).errors.length, 1);
  assert.equal(run(['20261207120000_Fix-Thing.sql']).errors.length, 1);
});

test('a version older than the base branch warns (db push needs --include-all) but does not fail', () => {
  const r = run(['20261204140000_late_branch.sql']);
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /older than the latest migration/);
});

test('a version equal to the latest base version is rejected as a duplicate', () => {
  const r = run(['20261204150000_same_stamp.sql']);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /already used/);
  assert.equal(r.warnings.length, 1);
});

test('two added files sharing a version are both rejected', () => {
  const r = run(['20261208000000_a.sql', '20261208000000_b.sql']);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0], /already used/);
});

test('editing or deleting an existing migration warns but does not fail', () => {
  const r = checkMigrations({
    baseFiles: base,
    headFiles: base.slice(1),
    changes: [
      { status: 'M', file: base[2] },
      { status: 'D', file: base[0] },
    ],
    readHead: () => '',
  });
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 2);
});

test('destructive SQL warns; comments and policy/function drops do not', () => {
  assert.deepEqual(destructiveStatements('DROP POLICY IF EXISTS p ON t; drop function if exists f();'), []);
  assert.deepEqual(destructiveStatements('-- drop table old;\n/* truncate x */ select 1;'), []);
  assert.deepEqual(destructiveStatements('ALTER TABLE t DROP COLUMN c;'), ['DROP COLUMN']);
  assert.deepEqual(destructiveStatements('drop table if exists t; truncate u;'), ['DROP TABLE', 'TRUNCATE']);
  const r = run(['20261209000000_cleanup.sql'], 'DELETE FROM wallet_transactions WHERE false;');
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 1);
});

test('versionKey pads short versions so they order with full timestamps', () => {
  assert.equal(versionKey('20260715i_sync.sql'), '20260715000000');
  assert.equal(versionKey('risk_management_system.sql'), null);
  assert.ok(versionKey('20260715i_sync.sql') < versionKey('20260715000001_x.sql'));
});
