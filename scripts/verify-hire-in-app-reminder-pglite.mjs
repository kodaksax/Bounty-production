/* scripts/verify-hire-in-app-reminder-pglite.mjs
 *
 * Functional checks for
 *   supabase/migrations/20261231210000_hire_in_app_reminder.sql
 * on an in-process PostgreSQL (PGlite): who gets the "hire in the app"
 * reminder, what it says, that it goes once per chat and at most once per
 * poster a day, the grants, the schedule, and the rollback.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-hire-in-app-reminder-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const UP = read('supabase/migrations/20261231210000_hire_in_app_reminder.sql');
const DOWN = read('supabase/rollbacks/production/20261231210000_hire_in_app_reminder.down.sql');

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TYPE message_type AS ENUM ('text', 'system', 'image', 'file');
  CREATE TYPE request_status AS ENUM ('pending', 'accepted', 'rejected');
  CREATE TABLE public.profiles (
    id uuid PRIMARY KEY, username text, account_status text, is_internal boolean, deleted_at timestamptz);
  CREATE TABLE public.bounties (
    id uuid PRIMARY KEY, title text, status text, poster_id uuid, user_id uuid, is_test boolean);
  CREATE TABLE public.conversations (
    id uuid PRIMARY KEY, bounty_id uuid, is_group boolean, archived_at timestamp);
  CREATE TABLE public.conversation_participants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid, user_id uuid,
    left_at timestamp, deleted_at timestamptz);
  CREATE TABLE public.messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid, sender_id uuid,
    text text, created_at timestamptz, message_type message_type DEFAULT 'text', deleted_at timestamp);
  CREATE TABLE public.bounty_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, status request_status);
  CREATE TABLE public.notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text);
  ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['application', 'acceptance', 'completion', 'payment', 'message', 'follow', 'cancellation_request', 'cancellation_accepted', 'cancellation_rejected', 'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated', 'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed', 'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled', 'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge', 'application_pending_reminder', 'application_expired', 'rating_reminder', 'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest', 'proof_consent_request', 'moderation_alert', 'offer_not_chosen', 'support_reply', 'call_missed', 'call_incoming', 'admin_nudge', 'account_restored', 'support_case_reply', 'rehire_invite', 'payout_setup_complete']));
  CREATE TABLE public.notifications_outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipients jsonb, title text, body text,
    data jsonb, bounty_id text, created_at timestamptz DEFAULT now());
  CREATE TABLE public.job_health_expectations (
    job_name text PRIMARY KEY, max_silence interval, probe_sql text, description text);
  CREATE TABLE public.heartbeats (job_name text, at timestamptz DEFAULT now());
  CREATE FUNCTION public.record_job_heartbeat(p_job_name text, p_detail jsonb DEFAULT '{}'::jsonb)
    RETURNS void LANGUAGE sql AS $$ INSERT INTO public.heartbeats (job_name) VALUES (p_job_name) $$;
  CREATE SCHEMA cron;
  CREATE TABLE cron.job (jobid bigserial PRIMARY KEY, jobname text, schedule text, command text);
  CREATE FUNCTION cron.schedule(p_name text, p_schedule text, p_command text) RETURNS bigint
    LANGUAGE sql AS $$ INSERT INTO cron.job (jobname, schedule, command) VALUES (p_name, p_schedule, p_command) RETURNING jobid $$;
  CREATE FUNCTION cron.unschedule(p_jobid bigint) RETURNS boolean
    LANGUAGE sql AS $$ DELETE FROM cron.job WHERE jobid = p_jobid RETURNING true $$;
`);

await db.exec(UP);

// People
const P = '10000000-0000-4000-8000-000000000001'; // poster
const P2 = '10000000-0000-4000-8000-000000000002'; // second poster
const H = '20000000-0000-4000-8000-000000000001'; // helper
const H2 = '20000000-0000-4000-8000-000000000002';
const H3 = '20000000-0000-4000-8000-000000000003';
const HBAN = '20000000-0000-4000-8000-000000000004';
const HINT = '20000000-0000-4000-8000-000000000005';
const HREJ = '20000000-0000-4000-8000-000000000006';

let n = 0;
const uuid = (prefix) => `${prefix}-0000-4000-8000-${String(++n).padStart(12, '0')}`;

/** A job with one chat between its poster and a helper. */
async function chat({ poster = P, helper = H, status = 'open', isTest = false, lastHoursAgo = 30, helperWrote = true, posterWrote = true, title = 'Mow the lawn', onlySystemFromHelper = false, third = null }) {
  const job = uuid('b0000000');
  const conv = uuid('c0000000');
  await q('INSERT INTO public.bounties (id, title, status, poster_id, user_id, is_test) VALUES ($1,$2,$3,$4,$4,$5)', [job, title, status, poster, isTest]);
  await q('INSERT INTO public.conversations (id, bounty_id, is_group) VALUES ($1,$2,false)', [conv, job]);
  await q('INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ($1,$2),($1,$3)', [conv, poster, helper]);
  if (third) await q('INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ($1,$2)', [conv, third]);
  if (posterWrote) await q(`INSERT INTO public.messages (conversation_id, sender_id, created_at) VALUES ($1,$2, now() - make_interval(hours => $3 + 2))`, [conv, poster, lastHoursAgo]);
  if (helperWrote) await q(`INSERT INTO public.messages (conversation_id, sender_id, created_at, message_type) VALUES ($1,$2, now() - make_interval(hours => $3), $4)`, [conv, helper, lastHoursAgo, onlySystemFromHelper ? 'system' : 'text']);
  return { job, conv };
}

async function reset() {
  for (const t of ['notifications_outbox', 'hire_in_app_reminder_ledger', 'messages', 'conversation_participants', 'conversations', 'bounty_requests', 'bounties', 'profiles']) {
    await q(`DELETE FROM public.${t}`);
  }
  await q(`INSERT INTO public.profiles (id, username, account_status, is_internal) VALUES
    ($1, 'Maya Lee', 'active', false), ($2, 'Sam', 'active', false),
    ($3, 'Jordan K', 'active', false), ($4, 'Riley', 'active', false), ($5, 'Alex', NULL, NULL),
    ($6, 'Banned', 'banned', false), ($7, 'Staff', 'active', true), ($8, 'Turned Down', 'active', false)`,
    [P, P2, H, H2, H3, HBAN, HINT, HREJ]);
}
const run = async () => (await q('SELECT public.fn_remind_hire_in_app() AS c')).rows[0].c;
const outbox = async () => (await q('SELECT recipients, title, body, data, bounty_id FROM public.notifications_outbox ORDER BY data->>\'role\' DESC')).rows;

console.log('Who gets it:');
await reset();
const good = await chat({});
let sent = await run();
let rows = await outbox();
check('a quiet two-way chat on an open job is reminded once', sent === 1 && rows.length === 2, { sent, rows: rows.length });
const poster = rows.find((r) => r.data.role === 'poster');
const helper = rows.find((r) => r.data.role === 'helper');
check('the poster gets one', JSON.stringify(poster?.recipients) === JSON.stringify([P]), poster?.recipients);
check('the helper gets one', JSON.stringify(helper?.recipients) === JSON.stringify([H]), helper?.recipients);
check('poster copy, no offer yet', poster?.title === 'Ready to hire Jordan?' &&
  poster?.body === 'You and Jordan talked about "Mow the lawn". Ask them to send an offer in the app, then hire them there. You pay when you hire, and the money is held until you approve the work.', poster);
check('helper copy, no offer yet', helper?.title === 'Still talking about "Mow the lawn"?' &&
  helper?.body === 'If you and Maya agreed on the job, send your offer in the app so they can hire you there. That way your pay is held for you before you start.', helper);
check('hasOffer is false on both', rows.every((r) => r.data.hasOffer === false), rows.map((r) => r.data.hasOffer));
check('no copy mentions any other way to pay', rows.every((r) => !/venmo|cash|zelle|paypal|outside/i.test(r.body)));
check('typed, with the job and the chat', rows.every((r) => r.data.type === 'hire_in_app_reminder' && r.data.bountyId === good.job && r.data.conversationId === good.conv && r.bounty_id === good.job), rows.map((r) => r.data));
check('a second run sends nothing (once per chat)', (await run()) === 0 && (await outbox()).length === 2);
check('the job is unchanged', (await q('SELECT status FROM public.bounties WHERE id = $1', [good.job])).rows[0].status === 'open');

console.log('Who does not:');
const cases = [
  ['a chat still going (last message 3 hours ago)', { lastHoursAgo: 3 }],
  ['a chat quiet for over a week (no backlog)', { lastHoursAgo: 24 * 9 }],
  ['only the poster wrote', { helperWrote: false }],
  ['only the helper wrote', { posterWrote: false }],
  ['the helper only has a system line', { onlySystemFromHelper: true }],
  ['the job is in progress (someone was hired)', { status: 'in_progress' }],
  ['the job was taken down', { status: 'deleted' }],
  ['a test job', { isTest: true }],
  ['a banned helper', { helper: HBAN }],
  ['an internal account', { helper: HINT }],
  ['a group chat with a third person', { third: H3 }],
];
for (const [name, opts] of cases) {
  await reset();
  await chat(opts);
  const c = await run();
  check(name, c === 0 && (await outbox()).length === 0, c);
}
await reset();
const rej = await chat({ helper: HREJ });
await q(`INSERT INTO public.bounty_requests (bounty_id, hunter_id, status) VALUES ($1, $2, 'rejected')`, [rej.job, HREJ]);
check('the poster turned this person\'s offer down', (await run()) === 0);
await reset();
const pend = await chat({});
await q(`INSERT INTO public.bounty_requests (bounty_id, hunter_id, status) VALUES ($1, $2, 'pending')`, [pend.job, H]);
check('a pending offer still gets it', (await run()) === 1);
rows = await outbox();
check('poster copy, offer waiting', rows.find((r) => r.data.role === 'poster')?.body ===
  'You and Jordan talked about "Mow the lawn". Hire in the app to lock it in. You pay when you hire, and the money is held until you approve the work.', rows.map((r) => r.body));
check('helper copy, offer waiting', rows.find((r) => r.data.role === 'helper')?.body ===
  'If you and Maya agreed on the job, ask them to hire you in the app before you start. That way your pay is held for you in the app.', rows.map((r) => r.body));
check('hasOffer is true on both', rows.every((r) => r.data.hasOffer === true));

console.log('Limits:');
await reset();
await chat({ helper: H, lastHoursAgo: 30 });
await chat({ helper: H2, lastHoursAgo: 40 });
await chat({ poster: P2, helper: H3, lastHoursAgo: 50 });
sent = await run();
rows = await outbox();
const postersTold = rows.filter((r) => r.data.role === 'poster').map((r) => r.recipients[0]).sort();
check('at most one per poster a day; other posters are not held back', sent === 2 && JSON.stringify(postersTold) === JSON.stringify([P, P2].sort()), { sent, postersTold });
check('the poster\'s most recent quiet chat goes first', rows.some((r) => r.data.role === 'helper' && r.recipients[0] === H));
await q(`UPDATE public.hire_in_app_reminder_ledger SET sent_at = now() - interval '25 hours'`);
check('the next day the other chat is reminded', (await run()) === 1);
check('and then nothing is left', (await run()) === 0);
await reset();
await chat({ title: '   ' });
await q(`UPDATE public.profiles SET username = NULL WHERE id = $1`, [H]);
await run();
rows = await outbox();
check('blank title and missing name fall back to plain words',
  rows.find((r) => r.data.role === 'poster')?.title === 'Ready to hire them?' &&
  rows.find((r) => r.data.role === 'poster')?.body.startsWith('You and your helper talked about "your job". '), rows.map((r) => [r.title, r.body]));

console.log('Bell, grants, schedule:');
await q(`INSERT INTO public.notifications (type) VALUES ('hire_in_app_reminder')`);
check('the bell accepts the new type', true);
let keptOld = true;
try { await q(`INSERT INTO public.notifications (type) VALUES ('payout_setup_complete')`); } catch { keptOld = false; }
check('older types are still allowed', keptOld);
const grant = async (role) => (await q(`SELECT has_function_privilege($1, 'public.fn_remind_hire_in_app()', 'EXECUTE') AS g`, [role])).rows[0].g;
check('anon cannot run it', (await grant('anon')) === false);
check('authenticated cannot run it', (await grant('authenticated')) === false);
check('service_role can', (await grant('service_role')) === true);
const tgrant = async (role) => (await q(`SELECT has_table_privilege($1, 'public.hire_in_app_reminder_ledger', 'SELECT') AS g`, [role])).rows[0].g;
check('clients cannot read the ledger', (await tgrant('anon')) === false && (await tgrant('authenticated')) === false);
check('the ledger has row security on', (await q(`SELECT relrowsecurity AS r FROM pg_class WHERE relname = 'hire_in_app_reminder_ledger'`)).rows[0].r === true);
const cronJobs = (await q(`SELECT schedule, command FROM cron.job WHERE jobname = 'hire-in-app-reminder-hourly'`)).rows;
check('scheduled hourly', cronJobs.length === 1 && cronJobs[0].schedule === '41 * * * *', cronJobs);
await db.exec(cronJobs[0].command);
check('the cron command runs and records a heartbeat', (await q(`SELECT count(*)::int AS c FROM public.heartbeats WHERE job_name = 'hire-in-app-reminder-hourly'`)).rows[0].c === 1);
const exp = (await q(`SELECT max_silence::text AS m FROM public.job_health_expectations WHERE job_name = 'hire-in-app-reminder-hourly'`)).rows;
check('health expectation registered (3 hours)', exp.length === 1 && exp[0].m === '03:00:00', exp);
await db.exec(UP);
check('re-applying keeps one schedule', (await q(`SELECT count(*)::int AS c FROM cron.job WHERE jobname = 'hire-in-app-reminder-hourly'`)).rows[0].c === 1);

console.log('Rollback:');
await db.exec(DOWN);
check('schedule removed', (await q(`SELECT count(*)::int AS c FROM cron.job WHERE jobname = 'hire-in-app-reminder-hourly'`)).rows[0].c === 0);
check('expectation removed', (await q(`SELECT count(*)::int AS c FROM public.job_health_expectations WHERE job_name = 'hire-in-app-reminder-hourly'`)).rows[0].c === 0);
check('function and ledger removed',
  (await q(`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'fn_remind_hire_in_app'`)).rows[0].c === 0 &&
  (await q(`SELECT count(*)::int AS c FROM pg_class WHERE relname = 'hire_in_app_reminder_ledger'`)).rows[0].c === 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
