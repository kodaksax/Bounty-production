#!/usr/bin/env node
/**
 * SEC-01 / SEC-02 acceptance on STAGING, with disposable users only.
 *
 *   node scripts/verify-profiles-guard-staging.mjs [--keep]
 *
 * Prerequisites (staging only):
 *   - migrations 20261207210000_profiles_guard_insert_and_account_status and
 *     20261207210100_revoke_user_sessions applied;
 *   - this branch's supabase/functions/admin-profiles deployed.
 * Needs .env.staging: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.
 * Refuses to run against anything but gwumwpoomwvkjyibdmpj.
 *
 * Creates five throwaway users (sec0102-<run>-*@example.com) plus one
 * throwaway admin (app_metadata.role = 'admin'), runs the checks, then deletes
 * every user it created (unless --keep). Touches no other account, no money.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';

const require = createRequire(import.meta.url);
const { createClient } = require('@supabase/supabase-js');

const STAGING_REF = 'gwumwpoomwvkjyibdmpj';
const keep = process.argv.includes('--keep');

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
const SERVICE = env.SUPABASE_SERVICE_ROLE_KEY;
const opts = { auth: { autoRefreshToken: false, persistSession: false } };
const svc = createClient(URL_, SERVICE, opts);

const run = randomBytes(4).toString('hex');
const password = `Sec0102-${randomBytes(9).toString('base64url')}!`;
const created = [];
let failures = 0;
function check(name, ok, info) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info !== undefined ? '  -- ' + JSON.stringify(info) : ''}`);
}

async function makeUser(tag, appMetadata) {
  const email = `sec0102-${run}-${tag}@example.com`;
  const { data, error } = await svc.auth.admin.createUser({
    email, password, email_confirm: true, ...(appMetadata ? { app_metadata: appMetadata } : {}),
  });
  if (error) throw new Error(`createUser ${tag}: ${error.message}`);
  created.push(data.user.id);
  const client = createClient(URL_, ANON, opts);
  const { data: s, error: e2 } = await client.auth.signInWithPassword({ email, password });
  if (e2) throw new Error(`signIn ${tag}: ${e2.message}`);
  return { id: data.user.id, email, client, session: s.session };
}

async function profile(id) {
  const { data } = await svc
    .from('profiles')
    .select('balance, balance_frozen, verified, role, account_status, id_verification_status, stripe_connect_account_id, stripe_connect_payouts_enabled')
    .eq('id', id)
    .maybeSingle();
  return data;
}

async function adminProfiles(admin, body) {
  const res = await fetch(`${URL_}/functions/v1/admin-profiles`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin.session.access_token}`, apikey: ANON, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function refreshFails(session) {
  const c = createClient(URL_, ANON, opts);
  const { data, error } = await c.auth.refreshSession({ refresh_token: session.refresh_token });
  return { failed: !!error || !data?.session, error: error?.message };
}

async function main() {
  console.log(`run ${run} on ${STAGING_REF}`);
  const a = await makeUser('a');
  const b = await makeUser('b');
  const c = await makeUser('c');
  const d = await makeUser('d');
  const e = await makeUser('e');
  const admin = await makeUser('admin', { role: 'admin' });

  // SEC-01a: deleting your own profile is refused
  let r = await a.client.from('profiles').delete().eq('id', a.id).select('id');
  check('SEC-01a user DELETE own profile -> 42501', r.error?.code === '42501', r.error ?? r.data);
  check('SEC-01a profile still exists', !!(await profile(a.id)));

  // SEC-01b: with no profile row (removed server-side), a client insert with
  // protected values is stored with server defaults.
  await svc.from('profiles').delete().eq('id', b.id);
  r = await b.client.from('profiles').insert({
    id: b.id, username: `sec0102_${run}_b`, balance: 50, verified: true, role: 'admin',
    account_status: 'active', id_verification_status: 'approved',
    stripe_connect_account_id: 'acct_sec0102fake', stripe_connect_payouts_enabled: true,
  });
  const pb = await profile(b.id);
  check('SEC-01b client INSERT stored with server defaults',
    !r.error && pb && Number(pb.balance) === 0 && pb.verified !== true && pb.role !== 'admin' &&
      pb.stripe_connect_account_id === null && pb.stripe_connect_payouts_enabled !== true &&
      pb.id_verification_status === 'unverified', r.error ?? pb);

  // SEC-01c: normal signup upsert still works (auth-profile-service shape)
  r = await b.client.from('profiles').upsert({ id: b.id, username: `sec0102_${run}_b2` }, { onConflict: 'id' }).select('id').single();
  check('SEC-01c signup upsert on existing row', !r.error && r.data?.id === b.id, r.error);
  r = await a.client.from('profiles').update({ username: `sec0102_${run}_a2` }).eq('id', a.id).select('id').single();
  check('SEC-01c ordinary profile edit', !r.error, r.error);

  // SEC-01d: service-role insert keeps a balance (disposable row, deleted below)
  await svc.from('profiles').delete().eq('id', c.id);
  r = await svc.from('profiles').insert({ id: c.id, username: `sec0102_${run}_c`, balance: 50 });
  check('SEC-01d service_role INSERT keeps balance 50', !r.error && Number((await profile(c.id))?.balance) === 50, r.error);
  await svc.from('profiles').update({ balance: 0 }).eq('id', c.id);

  // SEC-01e: account deletion through the auth Edge Function
  const del = await fetch(`${URL_}/functions/v1/auth/delete-account`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${c.session.access_token}`, apikey: ANON },
  });
  const delBody = await del.json().catch(() => null);
  const { data: cUser } = await svc.auth.admin.getUserById(c.id);
  check('SEC-01e auth/delete-account removes auth user and profile',
    del.ok && delBody?.success === true && !cUser?.user && !(await profile(c.id)), { status: del.status, delBody });

  // SEC-02a: suspended user cannot reinstate themselves (token issued before suspension)
  let s = await adminProfiles(admin, { action: 'updateStatus', id: d.id, status: 'suspended', reason: `sec0102 ${run} test` });
  check('admin suspends D (200, sessions revoked)', s.status === 200 && s.body?.auth?.sessionsRevoked >= 1, s);
  r = await d.client.from('profiles').update({ account_status: 'active' }).eq('id', d.id).select('id');
  check('SEC-02a suspended user sets account_status=active -> 42501', r.error?.code === '42501', r.error ?? r.data);
  check('SEC-02a status still suspended', (await profile(d.id))?.account_status === 'suspended');
  const dRefresh = await refreshFails(d.session);
  check('suspend: refresh token no longer works', dRefresh.failed, dRefresh);

  // SEC-02d: anon cannot change it
  const anonClient = createClient(URL_, ANON, opts);
  r = await anonClient.from('profiles').update({ account_status: 'active' }).eq('id', d.id).select('id');
  check('SEC-02d anon UPDATE changes nothing', !!r.error || (r.data ?? []).length === 0, r.error ?? r.data);

  // Ban: auth-level ban + refresh fails + sign-in refused
  s = await adminProfiles(admin, { action: 'updateStatus', id: e.id, status: 'banned', reason: `sec0102 ${run} test` });
  check('admin bans E (200, ban set)', s.status === 200 && s.body?.auth?.ban === 'set', s);
  const { data: eUser } = await svc.auth.admin.getUserById(e.id);
  check('ban: auth.users.banned_until is in the future',
    !!eUser?.user?.banned_until && new Date(eUser.user.banned_until) > new Date(), eUser?.user?.banned_until);
  const eRefresh = await refreshFails(e.session);
  check('ban: token refresh fails', eRefresh.failed, eRefresh);
  const eSignIn = await createClient(URL_, ANON, opts).auth.signInWithPassword({ email: e.email, password });
  check('ban: password sign-in refused', !!eSignIn.error, eSignIn.error?.message);

  // SEC-02b: restore writes a log row and clears the auth ban
  const since = new Date(Date.now() - 1000).toISOString();
  s = await adminProfiles(admin, { action: 'updateStatus', id: e.id, status: 'active', reason: `sec0102 ${run} restore` });
  check('admin restores E (200, ban cleared)', s.status === 200 && s.body?.auth?.ban === 'cleared', s);
  const { data: logRows } = await svc
    .from('admin_action_log')
    .select('id, metadata, result')
    .eq('target_user_id', e.id)
    .eq('action_type', 'account_status_change')
    .gte('created_at', since);
  check('SEC-02b restore wrote an admin_action_log row',
    (logRows ?? []).some((l) => l.metadata?.new_status === 'active' && l.result === 'success'), logRows);
  const eAgain = await createClient(URL_, ANON, opts).auth.signInWithPassword({ email: e.email, password });
  check('restore: sign-in works again', !eAgain.error, eAgain.error?.message);

  // Negative control: a non-admin cannot call admin-profiles
  s = await adminProfiles(a, { action: 'updateStatus', id: d.id, status: 'active', reason: 'x' });
  check('non-admin updateStatus -> 403', s.status === 403, s);
}

async function cleanup() {
  if (keep) {
    console.log(`--keep: left users ${created.join(', ')}`);
    return;
  }
  for (const id of created) {
    await svc.auth.admin.deleteUser(id).catch(() => {});
  }
  console.log(`cleaned up ${created.length} disposable users`);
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
