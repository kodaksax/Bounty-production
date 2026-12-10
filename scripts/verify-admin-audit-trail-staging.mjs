#!/usr/bin/env node
/**
 * SEC-03 + FIN-02 acceptance on STAGING, with disposable data only.
 *
 *   node scripts/verify-admin-audit-trail-staging.mjs --bounty=<staging bounty uuid> [--keep]
 *
 * Prerequisites (staging only): migrations 20261207220000, 20261207220100 and
 * 20261207220200 applied. Needs .env.staging (SUPABASE_URL, SUPABASE_ANON_KEY,
 * SUPABASE_SERVICE_ROLE_KEY). Refuses any project but gwumwpoomwvkjyibdmpj.
 *
 * --bounty names an existing staging test bounty to link the adjustment to (a
 * bounty insert fires dispatch, notification and posting-policy triggers, so
 * the script does not create one). That bounty is only read and linked; its
 * own rows are not changed.
 *
 * Creates a throwaway admin, a throwaway non-admin and a throwaway target
 * user. The only money moved is +$1.00 and then -$1.00 on the throwaway
 * target's in-app balance; both ledger rows are deleted at the end, so the
 * bounty's money block is back to how it was. Users are deleted too (unless
 * --keep). admin_action_log rows stay: that table is append-only by design.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';

const require = createRequire(import.meta.url);
const { createClient } = require('@supabase/supabase-js');

const STAGING_REF = 'gwumwpoomwvkjyibdmpj';
const keep = process.argv.includes('--keep');
const bountyArg = process.argv.find((a) => a.startsWith('--bounty='))?.slice('--bounty='.length);
if (!bountyArg || !/^[0-9a-f-]{36}$/i.test(bountyArg)) {
  console.error('Pass --bounty=<uuid of a staging test bounty> to link the adjustment to.');
  process.exit(2);
}

function loadEnv(file) {
  const env = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}
const env = loadEnv('.env.staging');
const URL_ = env.SUPABASE_URL;
if (!URL_ || !URL_.includes(STAGING_REF)) {
  console.error(`Refusing: SUPABASE_URL is not staging (${STAGING_REF}).`);
  process.exit(2);
}
const ANON = env.SUPABASE_ANON_KEY;
const opts = { auth: { autoRefreshToken: false, persistSession: false } };
const svc = createClient(URL_, env.SUPABASE_SERVICE_ROLE_KEY, opts);
const anon = createClient(URL_, ANON, opts);

const run = randomBytes(4).toString('hex');
const password = `Fin02-${randomBytes(9).toString('base64url')}!`;
const users = [];
const ledgerRows = [];
const bountyId = bountyArg;
let failures = 0;
function check(name, ok, info) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info !== undefined ? '  -- ' + JSON.stringify(info) : ''}`);
}

async function makeUser(tag, appMetadata) {
  const email = `fin02-${run}-${tag}@example.com`;
  const { data, error } = await svc.auth.admin.createUser({
    email, password, email_confirm: true, ...(appMetadata ? { app_metadata: appMetadata } : {}),
  });
  if (error) throw new Error(`createUser ${tag}: ${error.message}`);
  users.push(data.user.id);
  const client = createClient(URL_, ANON, opts);
  const { error: e2 } = await client.auth.signInWithPassword({ email, password });
  if (e2) throw new Error(`signIn ${tag}: ${e2.message}`);
  return { id: data.user.id, client };
}

const adjust = (adminId, userId, amount, key, bounty) =>
  svc.rpc('admin_apply_balance_adjustment', {
    p_admin_id: adminId,
    p_user_id: userId,
    p_amount: amount,
    p_reason: `fin02 ${run} staging check`,
    p_idempotency_key: key,
    p_bounty_id: bounty,
  });

async function ledgerCounts(userId) {
  const [{ count: wt }, { count: log }] = await Promise.all([
    svc.from('wallet_transactions').select('id', { count: 'exact', head: true }).eq('user_id', userId),
    svc.from('admin_action_log').select('id', { count: 'exact', head: true }).eq('target_user_id', userId),
  ]);
  const { data: p } = await svc.from('profiles').select('balance').eq('id', userId).single();
  return { wt, log, balance: Number(p?.balance) };
}

async function main() {
  console.log(`run ${run} on ${STAGING_REF}`);
  const admin = await makeUser('admin', { role: 'admin' });
  const nonAdmin = await makeUser('user');
  const target = await makeUser('target');

  const { data: b, error: bErr } = await svc.from('bounties').select('id').eq('id', bountyId).maybeSingle();
  if (bErr || !b) throw new Error(`bounty ${bountyId} not found on staging`);
  const { data: d0 } = await admin.client.rpc('admin_bounty_detail', { p_bounty_id: bountyId });
  const adjBefore = Number(d0?.financial?.adjustment_count ?? 0);

  // FIN-02: non-admin actor refused, nothing written
  const before = await ledgerCounts(target.id);
  let r = await adjust(nonAdmin.id, target.id, 1, `fin02-${run}-nonadmin`, bountyId);
  const after = await ledgerCounts(target.id);
  check('FIN-02 service role with non-admin p_admin_id -> 42501', r.error?.code === '42501', r.error);
  check('FIN-02 ... and no ledger row, no audit row, balance unchanged',
    JSON.stringify(before) === JSON.stringify(after), { before, after });

  // FIN-02: admin actor with p_bounty_id
  const key = `fin02-${run}-credit`;
  r = await adjust(admin.id, target.id, 1, key, bountyId);
  const row = Array.isArray(r.data) ? r.data[0] : r.data;
  check('FIN-02 admin adjustment with p_bounty_id applies', !r.error && row?.replayed === false, r.error ?? row);
  if (row?.transaction_id) ledgerRows.push(row.transaction_id);
  r = await adjust(admin.id, target.id, 1, key, bountyId);
  const replay = Array.isArray(r.data) ? r.data[0] : r.data;
  check("replayed idempotency key returns 'replayed'", !r.error && replay?.replayed === true && replay.transaction_id === row?.transaction_id, r.error ?? replay);

  r = await admin.client.rpc('admin_bounty_detail', { p_bounty_id: bountyId });
  const fin = r.data?.financial;
  check('bounty money block reflects the adjustment',
    !r.error && Number(fin?.adjustment_count) === adjBefore + 1 &&
      (fin?.adjustments ?? []).some((a) => a.transaction_id === row?.transaction_id && Number(a.amount) === 1),
    r.error ?? fin);
  r = await nonAdmin.client.rpc('admin_bounty_detail', { p_bounty_id: bountyId });
  check('admin_bounty_detail: non-admin -> 42501', r.error?.code === '42501', r.error ?? r.data);

  // SEC-03
  r = await admin.client.from('admin_action_log').select('id').limit(5);
  check('SEC-03 admin reads admin_action_log: >= 1 row', !r.error && (r.data ?? []).length >= 1, r.error ?? r.data?.length);
  r = await nonAdmin.client.from('admin_action_log').select('id').limit(5);
  check('SEC-03 non-admin reads admin_action_log: 0 rows', !r.error && (r.data ?? []).length === 0, r.error ?? r.data);
  r = await anon.from('admin_action_log').select('id').limit(5);
  check('SEC-03 anon reads admin_action_log: error', !!r.error, r.data);
  r = await admin.client.from('payout_audit_log').select('id').limit(1);
  check('SEC-03 admin reads payout_audit_log without error', !r.error, r.error);
  r = await nonAdmin.client.from('payout_audit_log').select('id').limit(5);
  check('SEC-03 non-admin reads payout_audit_log: 0 rows', !r.error && (r.data ?? []).length === 0, r.error ?? r.data);
  r = await anon.from('payout_audit_log').select('id').limit(1);
  check('SEC-03 anon reads payout_audit_log: error', !!r.error, r.data);

  // Correction note
  const { data: logRow } = await svc.from('admin_action_log').select('id')
    .eq('target_user_id', target.id).eq('action_type', 'manual_balance_adjustment').eq('result', 'success').single();
  r = await admin.client.rpc('admin_add_action_log_note', { p_action_id: logRow.id, p_note: `fin02 ${run} note` });
  const noteId = r.data;
  const { data: note } = await svc.from('admin_action_log').select('*').eq('id', noteId).maybeSingle();
  check('note: admin appends a correction_note pointing at the entry',
    !r.error && note?.corrects_action_id === logRow.id && note?.admin_user_id === admin.id, r.error ?? note);
  r = await nonAdmin.client.rpc('admin_add_action_log_note', { p_action_id: logRow.id, p_note: 'forged' });
  check('note: non-admin -> 42501', r.error?.code === '42501', r.error ?? r.data);
  r = await anon.rpc('admin_add_action_log_note', { p_action_id: logRow.id, p_note: 'forged' });
  check('note: anon refused', !!r.error, r.data);

  // Put the throwaway balance back to where it started.
  r = await adjust(admin.id, target.id, -1, `fin02-${run}-reverse`, bountyId);
  const rev = Array.isArray(r.data) ? r.data[0] : r.data;
  if (rev?.transaction_id) ledgerRows.push(rev.transaction_id);
  check('cleanup: -$1.00 reverses the test credit', !r.error, r.error);
}

async function cleanup() {
  if (keep) {
    console.log(`--keep: left users ${users.join(', ')} and ledger rows ${ledgerRows.join(', ')}`);
    return;
  }
  // Only the two throwaway rows this run wrote (+1.00 / -1.00, net zero).
  if (ledgerRows.length) await svc.from('wallet_transactions').delete().in('id', ledgerRows);
  for (const id of users) await svc.auth.admin.deleteUser(id).catch(() => {});
  console.log(`cleaned up ${users.length} users and ${ledgerRows.length} test ledger rows (admin_action_log rows stay: append-only)`);
}

main()
  .catch((err) => {
    failures += 1;
    console.error(err);
  })
  .finally(async () => {
    await cleanup();
    console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
  });
