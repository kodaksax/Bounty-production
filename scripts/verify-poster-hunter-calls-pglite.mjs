/* scripts/verify-poster-hunter-calls-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261201120000_poster_hunter_calls.sql
 *
 * Builds the slice of the schema the migration reads (auth.users, profiles,
 * bounties, bounty_requests, bounty_disputes, blocked_users, and stand-ins
 * for is_account_active / is_blocked_pair / fn_bounty_funding_held), mirrors
 * Supabase's default grants (every new table/function granted to anon +
 * authenticated, so the migration's REVOKEs are what's tested), applies the
 * migration, then checks: who may call whom, that calls need the job's money
 * held, verified numbers, the on/off switch, quiet hours, the number reveal
 * and its log, grants, and that the rollback runs and the migration
 * re-applies.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-poster-hunter-calls-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const NAME = '20261201120000_poster_hunter_calls';
const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/${NAME}.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${NAME}.down.sql`, 'utf8');

const db = await PGlite.create();
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

// People
const P = '00000000-0000-0000-0000-0000000000a1';  // poster
const H = '00000000-0000-0000-0000-0000000000b1';  // hired helper
const A = '00000000-0000-0000-0000-0000000000c1';  // pending applicant
const R = '00000000-0000-0000-0000-0000000000d1';  // rejected applicant
const X = '00000000-0000-0000-0000-0000000000e1';  // outsider
const P2 = '00000000-0000-0000-0000-0000000000f1'; // poster with an unconfirmed phone
const N = '00000000-0000-0000-0000-0000000000f2';  // helper with no phone at all
const GONE = '00000000-0000-0000-0000-0000000000ff'; // no profile row
// Jobs
const B1 = '10000000-0000-0000-0000-000000000001'; // in progress, money held, P + H
const B2 = '10000000-0000-0000-0000-000000000002'; // open, A pending, R rejected
const B3 = '10000000-0000-0000-0000-000000000003'; // cancelled
const B4 = '10000000-0000-0000-0000-000000000004'; // completed yesterday (money released)
const B5 = '10000000-0000-0000-0000-000000000005'; // in progress, honor (no money)
const B6 = '10000000-0000-0000-0000-000000000006'; // in progress, money held, dispute open
const B7 = '10000000-0000-0000-0000-000000000007'; // in progress, money held, P2 + H
const B8 = '10000000-0000-0000-0000-000000000008'; // cancellation requested, money held, legacy user_id poster
const B9 = '10000000-0000-0000-0000-000000000009'; // in progress, money held, P + GONE
const B10 = '10000000-0000-0000-0000-000000000010'; // in progress, money held, P + N
const B11 = '10000000-0000-0000-0000-000000000011'; // completed, money still marked held

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid $$;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
-- As on Supabase: phone without '+', confirmed only after the code.
CREATE TABLE auth.users (id uuid PRIMARY KEY, phone text, phone_confirmed_at timestamptz);

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, username text, account_status text NOT NULL DEFAULT 'active',
  quiet_hours_start smallint, quiet_hours_end smallint, notification_timezone text);
CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, user_id uuid, poster_id uuid, accepted_by uuid, status text NOT NULL,
  title text, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.bounty_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, status text);
CREATE TABLE public.bounty_disputes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid NOT NULL, status text NOT NULL);
CREATE TABLE public.blocked_users (blocker_id uuid, blocked_id uuid);
-- Stand-in for the per-architecture escrow probes behind fn_bounty_funding_held.
CREATE TABLE public.test_money_held (bounty_id uuid PRIMARY KEY);

CREATE FUNCTION public.is_account_active(p_user_id uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT COALESCE((SELECT account_status = 'active' FROM public.profiles WHERE id = p_user_id), true) $$;
CREATE FUNCTION public.is_blocked_pair(p_user_a uuid, p_user_b uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.blocked_users
    WHERE (blocker_id = p_user_a AND blocked_id = p_user_b) OR (blocker_id = p_user_b AND blocked_id = p_user_a)) $$;
CREATE FUNCTION public.fn_bounty_funding_held(p_bounty_id uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.test_money_held WHERE bounty_id = p_bounty_id) $$;
REVOKE ALL ON FUNCTION public.fn_bounty_funding_held(uuid) FROM PUBLIC, anon, authenticated;

INSERT INTO public.profiles (id, username) VALUES
  ('${P}', 'Lee Smith'), ('${H}', 'maria_g'), ('${A}', 'Ann'), ('${R}', 'Rob'), ('${X}', 'Xavier'),
  ('${P2}', 'Pat'), ('${N}', 'Nia');
INSERT INTO auth.users (id, phone, phone_confirmed_at) VALUES
  ('${P}', '12025550101', now()), ('${H}', '12025550102', now()), ('${A}', '12025550103', now()),
  ('${X}', '12025550105', now()),
  ('${P2}', '12025550104', NULL),   -- added, code never entered
  ('${N}', NULL, NULL);
INSERT INTO public.bounties (id, user_id, poster_id, accepted_by, status, title) VALUES
  ('${B1}', '${P}', '${P}', '${H}', 'in_progress', 'Mow lawn'),
  ('${B2}', '${P}', '${P}', NULL, 'open', 'Paint fence'),
  ('${B3}', '${P}', '${P}', '${H}', 'cancelled', 'Old job'),
  ('${B4}', '${P}', '${P}', '${H}', 'completed', 'Recent job'),
  ('${B5}', '${P}', '${P}', '${H}', 'in_progress', 'Honor job'),
  ('${B6}', '${P}', '${P}', '${H}', 'in_progress', 'Disputed job'),
  ('${B7}', '${P2}', '${P2}', '${H}', 'in_progress', 'Other poster job'),
  ('${B8}', '${P}', NULL, '${H}', 'cancellation_requested', 'Legacy job'),
  ('${B9}', '${P}', '${P}', '${GONE}', 'in_progress', 'Ghost job'),
  ('${B10}', '${P}', '${P}', '${N}', 'in_progress', 'No-phone helper job'),
  ('${B11}', '${P}', '${P}', '${H}', 'completed', 'Completed, hold not yet cleared');
INSERT INTO public.test_money_held (bounty_id) VALUES
  ('${B1}'), ('${B6}'), ('${B7}'), ('${B8}'), ('${B9}'), ('${B10}'), ('${B11}'), ('${B3}');
INSERT INTO public.bounty_requests (bounty_id, hunter_id, status) VALUES
  ('${B2}', '${A}', 'pending'), ('${B2}', '${R}', 'rejected'), ('${B1}', '${H}', 'accepted');
INSERT INTO public.bounty_disputes (bounty_id, status) VALUES ('${B6}', 'open'), ('${B1}', 'resolved');
`);

// ── Helpers ────────────────────────────────────────────────────────────────
async function one(sql, params = []) {
  const r = await db.query(sql, params);
  return r.rows[0];
}
async function fn(sql, params = []) {
  const row = await one(sql, params);
  return row ? Object.values(row)[0] : undefined;
}
async function asRole(role, uid, sql, params = []) {
  await db.exec('BEGIN');
  try {
    // Always a claims object, as on Supabase; no user id = no sub.
    await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(uid ? { sub: uid, role } : { role })]);
    await db.exec(`SET LOCAL ROLE ${role}`);
    const r = await db.query(sql, params);
    await db.exec('COMMIT');
    return { rows: r.rows, value: r.rows[0] ? Object.values(r.rows[0])[0] : undefined };
  } catch (e) {
    await db.exec('ROLLBACK');
    return { error: e.code ?? e.message };
  }
}
const elig = (b, c, r) => fn(`SELECT public.fn_call_eligibility($1, $2, $3)`, [b, c, r]);
const reveal = (uid, b, other, entry = 'thread_header') =>
  asRole('authenticated', uid, `SELECT public.rpc_call_reveal_number($1, $2, $3)`, [b, other, entry]);
const avail = (uid, b, other) => asRole('authenticated', uid, `SELECT public.rpc_call_availability($1, $2)`, [b, other]);
const reveals = () => fn(`SELECT count(*)::int FROM public.call_number_reveals`);

// ── Apply ──────────────────────────────────────────────────────────────────
await db.exec(MIGRATION);
console.log('\nMigration applied');

console.log('\nWho may call whom');
let e = await elig(B1, P, H);
check('poster -> hired helper, money held: allowed, roles poster/hunter', e.allowed === true && e.caller_role === 'poster' && e.recipient_role === 'hunter', e);
e = await elig(B1, H, P);
check('hired helper -> poster: allowed, roles hunter/poster', e.allowed === true && e.caller_role === 'hunter', e);
check('poster -> pending applicant: not_hired', (await elig(B2, P, A)).reason === 'not_hired');
check('pending applicant -> poster: not_hired', (await elig(B2, A, P)).reason === 'not_hired');
check('rejected applicant -> poster: not_hired', (await elig(B2, R, P)).reason === 'not_hired');
check('outsider -> poster: not_participants', (await elig(B1, X, P)).reason === 'not_participants');
check('poster -> outsider: not_participants', (await elig(B1, P, X)).reason === 'not_participants');
check('same person: not_participants', (await elig(B1, P, P)).reason === 'not_participants');
check('unknown job: not_participants', (await elig('10000000-0000-0000-0000-0000000000ee', P, H)).reason === 'not_participants');
check('cancelled job (even with a stale hold): job_closed', (await elig(B3, P, H)).reason === 'job_closed');
check('completed job: job_closed', (await elig(B4, H, P)).reason === 'job_closed');
check('completed job whose hold is not cleared yet: job_closed', (await elig(B11, P, H)).reason === 'job_closed');
check('open dispute: dispute_open', (await elig(B6, H, P)).reason === 'dispute_open');
check('resolved dispute does not block (B1)', (await elig(B1, P, H)).allowed === true);
check('cancellation requested, legacy user_id poster: allowed', (await elig(B8, H, P)).allowed === true);
check('deleted helper account: unavailable', (await elig(B9, P, GONE)).reason === 'unavailable');

console.log('\nMoney must be held');
check('in progress, honor bounty (nothing held): not_funded', (await elig(B5, P, H)).reason === 'not_funded');
check('helper side of the honor bounty: not_funded', (await elig(B5, H, P)).reason === 'not_funded');
await db.exec(`DELETE FROM public.test_money_held WHERE bounty_id = '${B1}'`);
check('B1 refunded mid-job: not_funded', (await elig(B1, P, H)).reason === 'not_funded');
await db.exec(`INSERT INTO public.test_money_held VALUES ('${B1}')`);
check('B1 held again: allowed', (await elig(B1, P, H)).allowed === true);

console.log('\nVerified numbers and the switch');
check('poster with an unconfirmed phone: caller_no_phone', (await elig(B7, P2, H)).reason === 'caller_no_phone');
check('helper calling that poster: recipient_no_phone', (await elig(B7, H, P2)).reason === 'recipient_no_phone');
check('helper with no phone, as caller: caller_no_phone', (await elig(B10, N, P)).reason === 'caller_no_phone');
check('poster -> helper with no phone: recipient_no_phone', (await elig(B10, P, N)).reason === 'recipient_no_phone');

let r = await asRole('authenticated', H, `SELECT public.rpc_my_call_number()`);
check('my number: verified, last 4, on by default', r.value?.has_phone === true && r.value?.last4 === '0102' && r.value?.calls_enabled === true, r);
r = await asRole('authenticated', P2, `SELECT public.rpc_my_call_number()`);
check('my number, unconfirmed phone: has_phone false, no last 4', r.value?.has_phone === false && r.value?.last4 === null, r);

r = await asRole('authenticated', H, `SELECT public.rpc_set_calls_enabled(false)`);
check('helper turns calls off', r.value?.calls_enabled === false, r);
check('poster -> helper with calls off: recipient_no_phone', (await elig(B1, P, H)).reason === 'recipient_no_phone');
check('helper with calls off, as caller: caller_calls_off', (await elig(B1, H, P)).reason === 'caller_calls_off');
r = await asRole('authenticated', H, `SELECT public.rpc_set_calls_enabled(true)`);
check('helper turns calls back on', r.value?.calls_enabled === true && (await elig(B1, P, H)).allowed === true, r);
r = await asRole('authenticated', H, `SELECT public.rpc_set_calls_enabled(null)`);
check('null leaves the switch as it was', r.value?.calls_enabled === true, r);

console.log('\nBlocks and account state');
await db.exec(`INSERT INTO public.blocked_users VALUES ('${H}', '${P}')`);
check('helper blocked poster: poster -> helper unavailable', (await elig(B1, P, H)).reason === 'unavailable');
await db.exec(`DELETE FROM public.blocked_users`);
await db.exec(`UPDATE public.profiles SET account_status = 'suspended' WHERE id = '${P}'`);
check('suspended poster: account_inactive', (await elig(B1, P, H)).reason === 'account_inactive');
check('calling a suspended poster: unavailable', (await elig(B1, H, P)).reason === 'unavailable');
await db.exec(`UPDATE public.profiles SET account_status = 'active' WHERE id = '${P}'`);

console.log('\nQuiet hours');
await db.exec(`UPDATE public.profiles SET quiet_hours_start = 0, quiet_hours_end = 1439, notification_timezone = 'UTC' WHERE id = '${H}'`);
r = await avail(P, B1, H);
check('availability during the helper\'s quiet hours: quiet_hours', r.value?.allowed === false && r.value?.reason === 'quiet_hours', r);
r = await reveal(P, B1, H);
check('reveal during quiet hours: refused, no number', r.value?.ok === false && r.value?.reason === 'quiet_hours' && !r.value?.phone, r);
await db.exec(`UPDATE public.profiles SET notification_timezone = 'Not/AZone' WHERE id = '${H}'`);
check('unknown time zone never blocks', (await avail(P, B1, H)).value?.allowed === true);
await db.exec(`UPDATE public.profiles SET quiet_hours_start = NULL, quiet_hours_end = NULL, notification_timezone = NULL WHERE id = '${H}'`);

console.log('\nThe reveal');
const before = await reveals();
r = await reveal(P, B1, H, 'job_page');
check('poster gets the helper\'s number in E.164', r.value?.ok === true && r.value?.phone === '+12025550102' && r.value?.caller_role === 'poster', r);
r = await reveal(H, B1, P);
check('helper gets the poster\'s number', r.value?.ok === true && r.value?.phone === '+12025550101', r);
check('both reveals logged', (await reveals()) === before + 2);
const row = await one(`SELECT * FROM public.call_number_reveals WHERE caller_id = $1 ORDER BY created_at LIMIT 1`, [P]);
check('log row: job, caller, recipient, role, entry point', row?.bounty_id === B1 && row?.recipient_id === H && row?.caller_role === 'poster' && row?.entry_point === 'job_page', row);
// Look for the seeded numbers themselves (any of their national digits), not
// just "555": the row's UUIDs contain "555" by chance a few percent of the time.
const SEEDED_NUMBERS = ['2025550101', '2025550102', '2025550103'];
check('log row holds no phone number',
  !Object.values(row ?? {}).some((v) => typeof v === 'string' && SEEDED_NUMBERS.some((n) => v.replace(/\D/g, '').includes(n))),
  row);
r = await reveal(P, B1, H, 'something_else');
check('unknown entry point stored as unknown', r.value?.ok === true && (await fn(`SELECT entry_point FROM public.call_number_reveals ORDER BY created_at DESC LIMIT 1`)) === 'unknown');

const n0 = await reveals();
r = await reveal(P, B5, H);
check('honor bounty: refused not_funded, no number', r.value?.ok === false && r.value?.reason === 'not_funded' && !r.value?.phone, r);
r = await reveal(A, B2, P);
check('applicant: refused not_hired', r.value?.reason === 'not_hired', r);
r = await reveal(X, B1, H);
check('outsider asking for the helper\'s number: refused', r.value?.ok === false && r.value?.reason === 'not_participants', r);
r = await reveal(P, B4, H);
check('completed job: refused', r.value?.reason === 'job_closed', r);
r = await reveal(P2, B7, H);
check('caller without a confirmed phone: refused caller_no_phone', r.value?.reason === 'caller_no_phone', r);
check('refusals log nothing', (await reveals()) === n0);
r = await asRole('authenticated', null, `SELECT public.rpc_call_reveal_number($1, $2, 'job_page')`, [B1, H]);
check('signed-in role without a user id: not_signed_in', r.value?.ok === false && r.value?.reason === 'not_signed_in', r);

console.log('\nGrants');
r = await asRole('anon', null, `SELECT public.rpc_call_reveal_number($1, $2, 'job_page')`, [B1, H]);
check('anon cannot call rpc_call_reveal_number', r.error === '42501', r);
for (const f of ['rpc_call_availability($1, $2)', 'rpc_my_call_number()', 'rpc_set_calls_enabled(true)']) {
  const args = f.includes('$1') ? [B1, H] : [];
  r = await asRole('anon', null, `SELECT public.${f}`, args);
  check(`anon cannot call ${f.split('(')[0]}`, r.error === '42501', r);
}
for (const [f, args] of [
  ['fn_call_eligibility($1, $2, $3)', [B1, P, H]],
  ['fn_call_verified_phone($1)', [H]],
  ['fn_call_enabled($1)', [H]],
  ['fn_call_in_quiet_hours($1)', [H]],
]) {
  r = await asRole('authenticated', P, `SELECT public.${f}`, args);
  check(`authenticated cannot call ${f.split('(')[0]}`, r.error === '42501', r);
}
for (const t of ['call_number_reveals', 'user_call_settings']) {
  for (const role of ['anon', 'authenticated']) {
    r = await asRole(role, role === 'authenticated' ? P : null, `SELECT count(*) FROM public.${t}`);
    check(`${role} cannot read ${t}`, r.error === '42501', r);
  }
  r = await asRole('authenticated', P, `INSERT INTO public.${t} (${t === 'user_call_settings' ? 'user_id' : 'bounty_id, caller_role'}) VALUES ($1${t === 'user_call_settings' ? '' : ", 'poster'"})`, [t === 'user_call_settings' ? P : B1]);
  check(`authenticated cannot write ${t}`, r.error === '42501', r);
}
r = await asRole('service_role', null, `SELECT public.fn_call_eligibility($1, $2, $3)`, [B1, P, H]);
check('service_role can call fn_call_eligibility', r.value?.allowed === true, r);

console.log('\nRollback and re-apply');
await db.exec(ROLLBACK);
const leftovers = await fn(`SELECT count(*)::int FROM pg_proc WHERE proname LIKE 'fn_call_%' OR proname LIKE 'rpc_%call%'`);
const tables = await fn(`SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('call_number_reveals', 'user_call_settings')`);
check('rollback removes every call function and table', leftovers === 0 && tables === 0, { leftovers, tables });
check('rollback leaves auth.users phones alone', (await fn(`SELECT count(*)::int FROM auth.users WHERE phone IS NOT NULL`)) === 5);
await db.exec(MIGRATION);
check('migration re-applies after rollback', (await elig(B1, P, H)).allowed === true);
await db.exec(MIGRATION);
check('migration applies twice (idempotent)', (await elig(B1, P, H)).allowed === true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
