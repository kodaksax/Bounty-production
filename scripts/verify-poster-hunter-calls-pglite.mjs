/* scripts/verify-poster-hunter-calls-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261201120000_poster_hunter_calls.sql
 *
 * Builds the slice of the schema the migration touches (profiles, bounties,
 * bounty_requests, bounty_disputes, blocked_users, notifications + outbox,
 * channel preferences, the two helper functions), mirrors Supabase's default
 * grants (every new table/function granted to anon + authenticated, so the
 * migration's REVOKEs are what's tested), applies the migration, then checks:
 * who may call whom, RLS and grants, starting/claiming/ending calls, the
 * missed-call notice, call backs, rate limits, the sweep, number moves, and
 * that the rollback runs and the migration re-applies.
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
const P2 = '00000000-0000-0000-0000-0000000000f1'; // another poster who hired H
const GONE = '00000000-0000-0000-0000-0000000000ff'; // no profile row
// Jobs
const B1 = '10000000-0000-0000-0000-000000000001'; // in progress, P + H
const B2 = '10000000-0000-0000-0000-000000000002'; // open, A pending, R rejected
const B3 = '10000000-0000-0000-0000-000000000003'; // cancelled
const B4 = '10000000-0000-0000-0000-000000000004'; // completed 3 days ago
const B5 = '10000000-0000-0000-0000-000000000005'; // completed 10 days ago
const B6 = '10000000-0000-0000-0000-000000000006'; // in progress, dispute open
const B7 = '10000000-0000-0000-0000-000000000007'; // in progress, P2 + H
const B8 = '10000000-0000-0000-0000-000000000008'; // cancellation requested, legacy user_id poster
const B9 = '10000000-0000-0000-0000-000000000009'; // in progress, P + GONE

const NUM = { [P]: '+12025550101', [H]: '+12025550102', [A]: '+12025550103', [P2]: '+12025550104' };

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

CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, username text, account_status text NOT NULL DEFAULT 'active',
  quiet_hours_start smallint, quiet_hours_end smallint, notification_timezone text);
CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, user_id uuid, poster_id uuid, accepted_by uuid, status text NOT NULL,
  title text, completed_at timestamp without time zone, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.bounty_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, status text);
CREATE TABLE public.bounty_disputes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid NOT NULL, status text NOT NULL);
CREATE TABLE public.blocked_users (blocker_id uuid, blocked_id uuid);
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, type text NOT NULL, category text,
  title text, body text, data jsonb, read boolean DEFAULT false, count integer DEFAULT 1, created_at timestamptz DEFAULT now(),
  CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['message', 'offer_not_chosen']::text[])));
CREATE TABLE public.notifications_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipients jsonb, title text, body text, data jsonb, bounty_id text,
  created_at timestamptz DEFAULT now());
CREATE TABLE public.notification_channel_preferences (user_id uuid, category text, channel text, enabled boolean);

CREATE FUNCTION public.is_account_active(p_user_id uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT COALESCE((SELECT account_status = 'active' FROM public.profiles WHERE id = p_user_id), true) $$;
CREATE FUNCTION public.is_blocked_pair(p_user_a uuid, p_user_b uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.blocked_users
    WHERE (blocker_id = p_user_a AND blocked_id = p_user_b) OR (blocker_id = p_user_b AND blocked_id = p_user_a)) $$;

INSERT INTO public.profiles (id, username) VALUES
  ('${P}', 'Lee Smith'), ('${H}', 'maria_g'), ('${A}', 'Ann'), ('${R}', 'Rob'), ('${X}', 'Xavier'), ('${P2}', 'Pat');
INSERT INTO public.bounties (id, user_id, poster_id, accepted_by, status, title, completed_at) VALUES
  ('${B1}', '${P}', '${P}', '${H}', 'in_progress', 'Mow lawn', NULL),
  ('${B2}', '${P}', '${P}', NULL, 'open', 'Paint fence', NULL),
  ('${B3}', '${P}', '${P}', '${H}', 'cancelled', 'Old job', NULL),
  ('${B4}', '${P}', '${P}', '${H}', 'completed', 'Recent job', (now() - interval '3 days') AT TIME ZONE 'UTC'),
  ('${B5}', '${P}', '${P}', '${H}', 'completed', 'Older job', (now() - interval '10 days') AT TIME ZONE 'UTC'),
  ('${B6}', '${P}', '${P}', '${H}', 'in_progress', 'Disputed job', NULL),
  ('${B7}', '${P2}', '${P2}', '${H}', 'in_progress', 'Other poster job', NULL),
  ('${B8}', '${P}', NULL, '${H}', 'cancellation_requested', 'Legacy job', NULL),
  ('${B9}', '${P}', '${P}', '${GONE}', 'in_progress', 'Ghost job', NULL);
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
    if (uid) await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: uid, role })]);
    await db.exec(`SET LOCAL ROLE ${role}`);
    const r = await db.query(sql, params);
    await db.exec('COMMIT');
    return { rows: r.rows, affected: r.affectedRows };
  } catch (e) {
    await db.exec('ROLLBACK');
    return { error: e.code ?? e.message };
  }
}
const elig = (b, c, r) => fn(`SELECT public.fn_call_eligibility($1, $2, $3)`, [b, c, r]);
const start = (c, b, r, e = 'thread_header') => fn(`SELECT public.fn_call_start($1, $2, $3, $4)`, [c, b, r, e]);
const claim = (from, sid) => fn(`SELECT public.fn_call_claim_inbound($1, $2)`, [from, sid]);
const apply = (sid, key, status, reason = null, dur = null) =>
  fn(`SELECT public.fn_call_apply_event($1, $2, $3, $4, $5)`, [sid, key, status, reason, dur]);
const session = (id) => one(`SELECT * FROM public.call_sessions WHERE id = $1`, [id]);
// Make earlier calls not count toward "too soon" and the rate limits.
const ageCalls = () => db.exec(`UPDATE public.call_sessions SET created_at = created_at - interval '2 days',
  ringing_at = ringing_at - interval '2 days', ended_at = ended_at - interval '2 days'`);

// ── Apply ──────────────────────────────────────────────────────────────────
await db.exec(MIGRATION);
console.log('\nMigration applied');
for (const [id, num] of Object.entries(NUM)) {
  await db.query(`SELECT public.fn_call_number_upsert($1, $2)`, [id, num]);
}

console.log('\nWho may call whom');
let e = await elig(B1, P, H);
check('poster -> hired helper: allowed, roles poster/hunter', e.allowed === true && e.caller_role === 'poster' && e.recipient_role === 'hunter', e);
e = await elig(B1, H, P);
check('hired helper -> poster: allowed, roles hunter/poster', e.allowed === true && e.caller_role === 'hunter', e);
check('poster -> pending applicant: not_hired', (await elig(B2, P, A)).reason === 'not_hired');
check('pending applicant -> poster: not_hired', (await elig(B2, A, P)).reason === 'not_hired');
check('rejected applicant -> poster: not_hired', (await elig(B2, R, P)).reason === 'not_hired');
check('outsider -> poster: not_participants', (await elig(B1, X, P)).reason === 'not_participants');
check('poster -> outsider: not_participants', (await elig(B1, P, X)).reason === 'not_participants');
check('applicant of another job -> poster on B1: not_participants', (await elig(B1, A, P)).reason === 'not_participants');
check('same person: not_participants', (await elig(B1, P, P)).reason === 'not_participants');
check('unknown job: not_participants', (await elig('10000000-0000-0000-0000-0000000000ee', P, H)).reason === 'not_participants');
check('cancelled job: job_closed', (await elig(B3, P, H)).reason === 'job_closed');
check('completed 3 days ago: allowed', (await elig(B4, H, P)).allowed === true);
check('completed 10 days ago: job_closed', (await elig(B5, P, H)).reason === 'job_closed');
check('open dispute: dispute_open', (await elig(B6, H, P)).reason === 'dispute_open');
check('resolved dispute does not block (B1)', (await elig(B1, P, H)).allowed === true);
check('cancellation requested, legacy user_id poster: allowed', (await elig(B8, H, P)).allowed === true);
check('deleted helper account: unavailable', (await elig(B9, P, GONE)).reason === 'unavailable');

await db.exec(`INSERT INTO public.blocked_users VALUES ('${H}', '${P}')`);
check('helper blocked poster: poster -> helper unavailable', (await elig(B1, P, H)).reason === 'unavailable');
check('helper blocked poster: helper -> poster unavailable', (await elig(B1, H, P)).reason === 'unavailable');
await db.exec(`DELETE FROM public.blocked_users`);

await db.exec(`UPDATE public.profiles SET account_status = 'suspended' WHERE id = '${H}'`);
check('suspended helper as recipient: unavailable', (await elig(B1, P, H)).reason === 'unavailable');
check('suspended helper as caller: account_inactive', (await elig(B1, H, P)).reason === 'account_inactive');
await db.exec(`UPDATE public.profiles SET account_status = 'active' WHERE id = '${H}'`);

await db.exec(`UPDATE public.user_call_numbers SET calls_enabled = false WHERE user_id = '${H}'`);
check('helper switched calls off: poster -> helper recipient_no_phone', (await elig(B1, P, H)).reason === 'recipient_no_phone');
check('helper switched calls off: helper -> poster caller_calls_off', (await elig(B1, H, P)).reason === 'caller_calls_off');
await db.exec(`UPDATE public.user_call_numbers SET calls_enabled = true WHERE user_id = '${H}'`);
await db.exec(`DELETE FROM public.user_call_numbers WHERE user_id = '${H}'`);
check('helper has no number: poster -> helper recipient_no_phone', (await elig(B1, P, H)).reason === 'recipient_no_phone');
check('helper has no number: helper -> poster caller_no_phone', (await elig(B1, H, P)).reason === 'caller_no_phone');
await db.exec(`DELETE FROM public.user_call_numbers WHERE user_id = '${P}'`);
check('neither has a number: each is asked for their own (no deadlock)',
  (await elig(B1, P, H)).reason === 'caller_no_phone' && (await elig(B1, H, P)).reason === 'caller_no_phone');
await db.query(`SELECT public.fn_call_number_upsert($1, $2)`, [H, NUM[H]]);
await db.query(`SELECT public.fn_call_number_upsert($1, $2)`, [P, NUM[P]]);

const callable = (u) => fn(`SELECT public.fn_call_user_has_callable_job($1)`, [u]);
check('poster and hired helper may receive a verification text', (await callable(P)) === true && (await callable(H)) === true);
check('applicant and outsider may not', (await callable(A)) === false && (await callable(X)) === false);

console.log('\nRLS and grants');
let r = await asRole('authenticated', P, `SELECT * FROM public.user_call_numbers`);
check('signed-in user cannot read user_call_numbers', r.error === '42501', r);
r = await asRole('anon', null, `SELECT * FROM public.call_sessions`);
check('anon cannot read call_sessions', r.error === '42501', r);
r = await asRole('anon', null, `SELECT * FROM public.call_provider_events`);
check('anon cannot read call_provider_events', r.error === '42501', r);
for (const f of ['fn_call_start(uuid,uuid,uuid,text)', 'fn_call_eligibility(uuid,uuid,uuid)', 'fn_call_claim_inbound(text,text)',
  'fn_call_user_has_callable_job(uuid)', 'fn_call_lock_people(uuid,uuid)', 'fn_call_after_completion_window()',
  'fn_call_apply_event(uuid,text,text,text,integer,text)', 'fn_call_number_upsert(uuid,text)', 'fn_call_cancel(uuid,uuid)',
  'fn_call_sweep()', 'fn_call_notify_missed(uuid)', 'fn_call_notify_incoming(uuid)', 'fn_call_in_quiet_hours(uuid)']) {
  const g = await one(`SELECT has_function_privilege('anon', 'public.${f}', 'EXECUTE') AS anon,
                              has_function_privilege('authenticated', 'public.${f}', 'EXECUTE') AS auth`);
  check(`${f}: no EXECUTE for anon or authenticated`, !g.anon && !g.auth, g);
}
for (const f of ['fn_call_start(uuid,uuid,uuid,text)', 'fn_call_claim_inbound(text,text)', 'fn_call_apply_event(uuid,text,text,text,integer,text)',
  'fn_call_number_upsert(uuid,text)', 'fn_call_cancel(uuid,uuid)', 'fn_call_sweep()']) {
  check(`${f}: service_role may EXECUTE`, await fn(`SELECT has_function_privilege('service_role', 'public.${f}', 'EXECUTE')`));
}
for (const f of ['rpc_call_availability(uuid,uuid)', 'rpc_my_call_number()', 'rpc_set_calls_enabled(boolean)', 'rpc_remove_call_number()']) {
  const g = await one(`SELECT has_function_privilege('anon', 'public.${f}', 'EXECUTE') AS anon,
                              has_function_privilege('authenticated', 'public.${f}', 'EXECUTE') AS auth`);
  check(`${f}: authenticated only`, !g.anon && g.auth, g);
}
r = await asRole('authenticated', P, `SELECT public.rpc_call_availability($1, $2) AS v`, [B1, H]);
check('rpc_call_availability as poster about hired helper: allowed', r.rows?.[0]?.v?.allowed === true, r);
r = await asRole('authenticated', X, `SELECT public.rpc_call_availability($1, $2) AS v`, [B1, H]);
check('rpc_call_availability as outsider: not_participants', r.rows?.[0]?.v?.reason === 'not_participants', r);
r = await asRole('authenticated', P, `SELECT public.rpc_my_call_number() AS v`);
check('rpc_my_call_number shows last 4 only', r.rows?.[0]?.v?.last4 === '0101' && !JSON.stringify(r.rows[0].v).includes('2025550101'), r);
r = await asRole('authenticated', X, `SELECT public.rpc_my_call_number() AS v`);
check('rpc_my_call_number without a number: has_phone false', r.rows?.[0]?.v?.has_phone === false, r);
r = await asRole('authenticated', P, `SELECT public.rpc_set_calls_enabled(false) AS v`);
check('rpc_set_calls_enabled(false) turns my calls off', r.rows?.[0]?.v?.calls_enabled === false, r);
await asRole('authenticated', P, `SELECT public.rpc_set_calls_enabled(true)`);

// Quiet hours, in UTC, around now.
const nowMin = await fn(`SELECT (EXTRACT(hour FROM now() AT TIME ZONE 'UTC') * 60 + EXTRACT(minute FROM now() AT TIME ZONE 'UTC'))::int`);
await db.query(`UPDATE public.profiles SET quiet_hours_start = $1, quiet_hours_end = $2, notification_timezone = 'UTC' WHERE id = $3`,
  [(nowMin + 1380) % 1440, (nowMin + 60) % 1440, H]);
r = await asRole('authenticated', P, `SELECT public.rpc_call_availability($1, $2) AS v`, [B1, H]);
check('helper in quiet hours: availability says quiet_hours', r.rows?.[0]?.v?.reason === 'quiet_hours', r);
check('helper in quiet hours: start refused', (await start(P, B1, H)).reason === 'quiet_hours');
await db.query(`UPDATE public.profiles SET notification_timezone = 'Not/AZone' WHERE id = $1`, [H]);
check('unknown time zone never blocks', (await elig(B1, P, H)).allowed === true && (await fn(`SELECT public.fn_call_in_quiet_hours($1)`, [H])) === false);
await db.query(`UPDATE public.profiles SET quiet_hours_start = NULL, quiet_hours_end = NULL, notification_timezone = NULL WHERE id = $1`, [H]);

console.log('\nStarting a call');
let s1 = await start(P, B1, H);
check('poster starts a call: ok, dialing row', s1.ok === true && (await session(s1.session_id)).status === 'dialing', s1);
let s2 = await start(P, B1, H);
check('second tap: ok, the first attempt is superseded', s2.ok === true && (await session(s1.session_id)).status === 'canceled'
  && (await session(s1.session_id)).ended_reason === 'superseded', await session(s1.session_id));
check('both tap at once: helper is told the poster is calling', (await start(H, B1, P)).reason === 'they_are_calling_you');
check('pending applicant cannot start a call', (await start(A, B2, P)).ok === false);

r = await asRole('authenticated', P, `SELECT id FROM public.call_sessions WHERE id = $1`, [s2.session_id]);
check('caller can read the session', r.rows?.length === 1, r);
r = await asRole('authenticated', H, `SELECT id FROM public.call_sessions WHERE id = $1`, [s2.session_id]);
check('recipient can read the session', r.rows?.length === 1, r);
r = await asRole('authenticated', X, `SELECT id FROM public.call_sessions`);
check('outsider sees no sessions', r.rows?.length === 0, r);
r = await asRole('authenticated', P, `UPDATE public.call_sessions SET status = 'connected' WHERE id = $1`, [s2.session_id]);
check('caller cannot update a session', r.error === '42501', r);
r = await asRole('authenticated', P, `INSERT INTO public.call_sessions (bounty_id, caller_id, recipient_id, caller_role) VALUES ($1, $2, $3, 'poster')`, [B1, P, H]);
check('caller cannot insert a session', r.error === '42501', r);

console.log('\nThe call reaches the Bounty number');
const outboxBefore = await fn(`SELECT count(*)::int FROM public.notifications_outbox`);
let c = await claim(NUM[P], 'CA_first');
check('claim from the poster\'s phone: ok, recipient number for the second leg', c.ok === true && c.recipient_phone === NUM[H] && c.changed === true, c);
check('claim carries names and the job title', c.caller_name === 'Lee' && c.recipient_name === 'maria_g' && c.job_title === 'Mow lawn', c);
check('session is ringing with the CallSid', (await session(s2.session_id)).status === 'ringing' && (await session(s2.session_id)).provider_call_id === 'CA_first');
check('one "is calling you" push queued', (await fn(`SELECT count(*)::int FROM public.notifications_outbox`)) === outboxBefore + 1);
const inc = await one(`SELECT * FROM public.notifications_outbox ORDER BY created_at DESC LIMIT 1`);
check('incoming push: type call_incoming, skipInApp, for the helper', inc.data.type === 'call_incoming' && inc.data.skipInApp === true && inc.recipients[0] === H, inc);
c = await claim(NUM[P], 'CA_first');
check('replayed webhook: same answer, changed false, no second push', c.ok === true && c.changed === false
  && (await fn(`SELECT count(*)::int FROM public.notifications_outbox`)) === outboxBefore + 1, c);
check('unknown number: unknown_number', (await claim('+13135550199', 'CA_unknown')).reason === 'unknown_number');
check('known number, nothing pending: no_pending_call', (await claim(NUM[A], 'CA_none')).reason === 'no_pending_call');
check('another poster calling the helper now: busy', (await start(P2, B7, H)).reason === 'busy');
check('the ringing poster starting another call: you_are_on_a_call', (await start(P, B4, H)).reason === 'you_are_on_a_call');

console.log('\nAnswered, then ended');
let a = await apply(s2.session_id, 'screen:CA_leg2:1', 'connected');
check('recipient pressed 1: connected', a.changed === true && a.status === 'connected' && (await session(s2.session_id)).answered_at !== null, a);
a = await apply(s2.session_id, 'screen:CA_leg2:1', 'connected');
check('same event again: duplicate, no change', a.duplicate === true, a);
a = await apply(s2.session_id, 'dial:CA_first:completed', 'completed', 'hung_up', 125);
check('call ended: completed, 125 s', a.changed === true && a.status === 'completed' && a.duration_seconds === 125, a);
a = await apply(s2.session_id, 'status:CA_first:completed', 'failed', 'provider_error');
check('a later event cannot change an ended call', a.changed === false && (await session(s2.session_id)).status === 'completed', a);
check('a completed call writes no missed notice', (await fn(`SELECT count(*)::int FROM public.notifications WHERE type = 'call_missed'`)) === 0);

console.log('\nMissed, then called back');
s1 = await start(P, B1, H);
await claim(NUM[P], 'CA_second');
a = await apply(s1.session_id, 'dial:CA_second:no-answer', 'missed', 'no_answer');
check('no answer: missed', a.status === 'missed' && a.changed === true, a);
let missed = await one(`SELECT * FROM public.notifications WHERE type = 'call_missed'`);
check('missed notice for the helper, linking back to the poster', missed?.user_id === H && missed.data.otherUserId === P
  && missed.data.role === 'hunter' && missed.data.bountyId === B1 && missed.category === 'messages', missed);
check('missed push queued with skipInApp', (await fn(`SELECT count(*)::int FROM public.notifications_outbox WHERE data->>'type' = 'call_missed' AND (data->>'skipInApp')::boolean`)) === 1);
await apply(s1.session_id, 'status:CA_second:completed', 'canceled', 'caller_hung_up');
check('missed notice is sent once', (await fn(`SELECT count(*)::int FROM public.notifications WHERE type = 'call_missed'`)) === 1);
check('poster calling again within 2 minutes: too_soon', (await start(P, B1, H)).reason === 'too_soon');

c = await claim(NUM[H], 'CA_callback');
check('helper rings the Bounty number back: a new call to the poster', c.ok === true && c.caller_id === H && c.recipient_id === P
  && c.entry_point === 'phone_callback' && c.recipient_phone === NUM[P], c);
a = await apply(c.session_id, 'dial:CA_callback:completed', 'completed', 'hung_up', 30);
check('answered but never pressed 1: missed (not_confirmed), never completed', a.status === 'missed' && a.ended_reason === 'not_confirmed', a);
a = await apply(c.session_id, 'x:late', 'connected');
check('connected cannot follow an ended call', a.changed === false, a);

console.log('\nDeclined and cancelled');
await ageCalls();
s1 = await start(P, B1, H);
await claim(NUM[P], 'CA_decline');
a = await apply(s1.session_id, 'screen:CA_decline:2', 'declined', 'pressed_other');
check('recipient pressed something else: declined + missed notice', a.status === 'declined'
  && (await fn(`SELECT count(*)::int FROM public.notifications WHERE type = 'call_missed'`)) === 3, a);
await ageCalls();
s1 = await start(P, B1, H);
let cx = await fn(`SELECT public.fn_call_cancel($1, $2)`, [s1.session_id, H]);
check('only the caller can cancel', cx.ok === false && cx.reason === 'not_found', cx);
cx = await fn(`SELECT public.fn_call_cancel($1, $2)`, [s1.session_id, P]);
check('caller cancels while dialing: canceled', cx.changed === true && (await session(s1.session_id)).status === 'canceled', cx);
s1 = await start(P, B1, H);
await claim(NUM[P], 'CA_cancel_ringing');
cx = await fn(`SELECT public.fn_call_cancel($1, $2)`, [s1.session_id, P]);
check('caller cancels while ringing: returns the CallSid to hang up', cx.changed === false && cx.provider_call_id === 'CA_cancel_ringing', cx);
a = await apply(s1.session_id, 'status:CA_cancel_ringing:completed', 'canceled', 'caller_hung_up');
check('caller hung up while ringing: canceled, recipient still gets a missed notice', a.status === 'canceled'
  && (await fn(`SELECT count(*)::int FROM public.notifications WHERE type = 'call_missed'`)) === 4, a);

console.log('\nPermission changes after the tap');
await ageCalls();
s1 = await start(P, B1, H);
await db.exec(`INSERT INTO public.bounty_disputes (bounty_id, status) VALUES ('${B1}', 'under_review')`);
c = await claim(NUM[P], 'CA_revoked');
check('dispute opened between tap and dial: refused, session failed', c.ok === false && c.reason === 'dispute_open'
  && (await session(s1.session_id)).status === 'failed' && (await session(s1.session_id)).ended_reason === 'permission_revoked', c);
await db.exec(`DELETE FROM public.bounty_disputes WHERE bounty_id = '${B1}' AND status = 'under_review'`);

console.log('\nRate limits');
await ageCalls();
await db.exec(`INSERT INTO public.call_sessions (bounty_id, caller_id, recipient_id, caller_role, status, ringing_at, ended_at)
  SELECT '${B1}', '${P}', '${H}', 'poster', 'canceled', now() - interval '1 minute', now() - interval '3 minutes' FROM generate_series(1, 3)`);
check('3 rings to the same person in 10 minutes: rate_limited', (await start(P, B1, H)).reason === 'rate_limited');

console.log('\nThe sweep');
await ageCalls();
const d = await start(P, B1, H);
await db.query(`UPDATE public.call_sessions SET expires_at = now() - interval '1 minute' WHERE id = $1`, [d.session_id]);
await db.exec(`INSERT INTO public.call_sessions (bounty_id, caller_id, recipient_id, caller_role, status, ringing_at)
  VALUES ('${B7}', '${P2}', '${H}', 'poster', 'ringing', now() - interval '6 minutes')`);
await db.exec(`INSERT INTO public.call_sessions (bounty_id, caller_id, recipient_id, caller_role, status, ringing_at, answered_at)
  VALUES ('${B4}', '${H}', '${P}', 'hunter', 'connected', now() - interval '71 minutes', now() - interval '70 minutes')`);
const sw = await fn(`SELECT public.fn_call_sweep()`);
check('sweep closes a never-dialed call, a lost ring and a stuck call', sw.not_dialed === 1 && sw.abandoned_ringing === 1 && sw.abandoned_connected === 1, sw);
check('stuck call ends completed, capped at 60 minutes', (await one(`SELECT duration_seconds FROM public.call_sessions WHERE bounty_id = '${B4}'`)).duration_seconds === 3600);

console.log('\nConstraints and numbers');
let bad = await db.query(`UPDATE public.call_sessions SET status = 'completed', answered_at = NULL, ended_at = now() WHERE id = $1`, [d.session_id]).then(() => 'ok', (x) => x.code);
check('completed without an answer is refused by the table', bad === '23514', bad);
bad = await db.query(`INSERT INTO public.user_call_numbers (user_id, phone_e164) VALUES ($1, '+4420795555')`, [X]).then(() => 'ok', (x) => x.code);
check('non-US number refused', bad === '23514', bad);
bad = await db.query(`SELECT public.fn_call_number_upsert($1, '5551234')`, [X]).then(() => 'ok', (x) => x.code);
check('fn_call_number_upsert refuses a malformed number', bad === '22023', bad);
await db.query(`SELECT public.fn_call_number_upsert($1, $2)`, [X, NUM[A]]);
check('verifying a number moves it off the other account', (await fn(`SELECT user_id FROM public.user_call_numbers WHERE phone_e164 = $1`, [NUM[A]])) === X
  && (await fn(`SELECT count(*)::int FROM public.user_call_numbers WHERE user_id = $1`, [A])) === 0);
r = await asRole('authenticated', X, `SELECT public.rpc_remove_call_number() AS v`);
check('rpc_remove_call_number deletes my number', r.rows?.[0]?.v?.has_phone === false
  && (await fn(`SELECT count(*)::int FROM public.user_call_numbers WHERE user_id = $1`, [X])) === 0, r);
bad = await db.query(`INSERT INTO public.notifications (user_id, type) VALUES ($1, 'call_missed')`, [P]).then(() => 'ok', (x) => x.code);
check('notifications accepts call_missed', bad === 'ok', bad);
bad = await db.query(`INSERT INTO public.notifications (user_id, type) VALUES ($1, 'not_a_type')`, [P]).then(() => 'ok', (x) => x.code);
check('notifications still refuses unknown types', bad === '23514', bad);

console.log('\nRollback, then apply again');
const rb = await db.exec(ROLLBACK).then(() => 'ok', (x) => x.message);
check('rollback runs', rb === 'ok', rb);
check('rollback removed the tables', (await fn(`SELECT to_regclass('public.call_sessions') IS NULL AND to_regclass('public.user_call_numbers') IS NULL`)) === true);
check('rollback removed call notices', (await fn(`SELECT count(*)::int FROM public.notifications WHERE type LIKE 'call_%'`)) === 0);
const re = await db.exec(MIGRATION).then(() => 'ok', (x) => x.message);
check('migration applies again after rollback', re === 'ok', re);
const twice = await db.exec(MIGRATION).then(() => 'ok', (x) => x.message);
check('migration is re-runnable', twice === 'ok', twice);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
