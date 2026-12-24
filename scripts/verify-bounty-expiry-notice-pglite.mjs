/* scripts/verify-bounty-expiry-notice-pglite.mjs
 *
 * Functional checks for
 *   supabase/migrations/20261223190000_bounty_expiry_notice_open_jobs.sql
 * (#1237) on an in-process PostgreSQL (PGlite).
 *
 * The original function is loaded verbatim from
 * 20260712_add_bounty_expiry_notifications.sql, so the checks first show the
 * defect (a job in progress is told it is "no longer active"; long-gone
 * windows would all fire at once), then the fix, the schedule and health
 * expectation, the grants, a second run, and that the rollback restores the
 * old body and removes the schedule.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-bounty-expiry-notice-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const ORIGINAL = read('supabase/migrations/20260712_add_bounty_expiry_notifications.sql');
const UP = read('supabase/migrations/20261223190000_bounty_expiry_notice_open_jobs.sql');
const DOWN = read('supabase/rollbacks/production/20261223190000_bounty_expiry_notice_open_jobs.down.sql');

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE public.bounties (
    id uuid PRIMARY KEY, title text, status text, poster_id uuid, user_id uuid,
    end_date timestamptz);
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
await db.exec(ORIGINAL);

const P = '11111111-1111-4111-8111-111111111111';
const J = {
  openRecent: 'a0000000-0000-4000-8000-000000000001', // open, window ended 2 h ago: should be told
  inProgress: 'a0000000-0000-4000-8000-000000000002', // helper working, window ended: must NOT be told
  openOld: 'a0000000-0000-4000-8000-000000000003',    // open, window ended 30 days ago: no backlog blast
  openFuture: 'a0000000-0000-4000-8000-000000000004', // window still running
  noDate: 'a0000000-0000-4000-8000-000000000005',     // no end date at all
};
async function seed() {
  await q('DELETE FROM public.notifications_outbox');
  await q('DELETE FROM public.bounties');
  await q(`INSERT INTO public.bounties (id, title, status, poster_id, user_id, end_date) VALUES
    ($1, 'Mow the lawn', 'open', $6, $6, now() - interval '2 hours'),
    ($2, 'Paint a fence', 'in_progress', $6, $6, now() - interval '2 hours'),
    ($3, 'Old job', 'open', $6, $6, now() - interval '30 days'),
    ($4, 'Future job', 'open', $6, $6, now() + interval '1 day'),
    ($5, 'No date', 'open', $6, $6, NULL)`,
    [J.openRecent, J.inProgress, J.openOld, J.openFuture, J.noDate, P]);
}
const notified = async () => (await q('SELECT bounty_id FROM public.notifications_outbox ORDER BY bounty_id')).rows.map((r) => r.bounty_id);

console.log('Before (20260712 function):');
await seed();
await q('SELECT count(*) FROM public.enqueue_bounty_expiry_notifications()');
let n = await notified();
check('defect shown: the in-progress job is told it is "no longer active"', n.includes(J.inProgress), n);
check('defect shown: a window that ended 30 days ago fires too', n.includes(J.openOld), n);

console.log('After (20261223190000):');
await db.exec(UP);
await seed();
const first = await q('SELECT count(*)::int AS c FROM public.enqueue_bounty_expiry_notifications()');
n = await notified();
check('one notice, for the open job whose window just ended', first.rows[0].c === 1 && n.length === 1 && n[0] === J.openRecent, n);
check('never the job in progress', !n.includes(J.inProgress));
check('no backlog: a window that ended 30 days ago is skipped', !n.includes(J.openOld));
check('a running window and a job with no date are skipped', !n.includes(J.openFuture) && !n.includes(J.noDate));
const row = (await q('SELECT recipients, title, body, data FROM public.notifications_outbox')).rows[0];
check('sent to the poster', JSON.stringify(row.recipients) === JSON.stringify([P]), row.recipients);
check('says the time passed and what to do, never "no longer active"',
  row.body === 'The time you set for "Mow the lawn" has passed. Change the time or take it down.' && !/no longer active/i.test(row.body), row.body);
check('typed bounty_expiry with the job id (the app opens the job page)', row.data.type === 'bounty_expiry' && row.data.bounty_id === J.openRecent, row.data);
const stamped = (await q('SELECT expiry_notified_at IS NOT NULL AS s FROM public.bounties WHERE id = $1', [J.openRecent])).rows[0].s;
check('the job is stamped', stamped === true);
const status = (await q('SELECT status FROM public.bounties WHERE id = $1', [J.openRecent])).rows[0].status;
check('the job itself is unchanged (still open)', status === 'open', status);
const second = await q('SELECT count(*)::int AS c FROM public.enqueue_bounty_expiry_notifications()');
check('a second run sends nothing (once per job)', second.rows[0].c === 0 && (await notified()).length === 1);

const cronJobs = (await q(`SELECT schedule, command FROM cron.job WHERE jobname = 'bounty-expiry-notice-hourly'`)).rows;
check('scheduled hourly', cronJobs.length === 1 && cronJobs[0].schedule === '17 * * * *', cronJobs);
check('the cron command records a heartbeat', /record_job_heartbeat\('bounty-expiry-notice-hourly'\)/.test(cronJobs[0]?.command ?? ''));
await db.exec(cronJobs[0].command);
check('running the cron command works and beats', (await q(`SELECT count(*)::int AS c FROM public.heartbeats WHERE job_name = 'bounty-expiry-notice-hourly'`)).rows[0].c === 1);
const exp = (await q(`SELECT max_silence::text AS m FROM public.job_health_expectations WHERE job_name = 'bounty-expiry-notice-hourly'`)).rows;
check('health expectation registered (3 hours)', exp.length === 1 && exp[0].m === '03:00:00', exp);

const grant = async (role) => (await q(`SELECT has_function_privilege($1, 'public.enqueue_bounty_expiry_notifications()', 'EXECUTE') AS g`, [role])).rows[0].g;
check('anon cannot run it', (await grant('anon')) === false);
check('authenticated cannot run it', (await grant('authenticated')) === false);
check('service_role can (the expire-bounties function)', (await grant('service_role')) === true);

await db.exec(UP);
check('re-applying keeps one schedule', (await q(`SELECT count(*)::int AS c FROM cron.job WHERE jobname = 'bounty-expiry-notice-hourly'`)).rows[0].c === 1);

console.log('Rollback:');
await db.exec(DOWN);
check('schedule removed', (await q(`SELECT count(*)::int AS c FROM cron.job WHERE jobname = 'bounty-expiry-notice-hourly'`)).rows[0].c === 0);
check('expectation removed', (await q(`SELECT count(*)::int AS c FROM public.job_health_expectations WHERE job_name = 'bounty-expiry-notice-hourly'`)).rows[0].c === 0);
await seed();
await q('SELECT count(*) FROM public.enqueue_bounty_expiry_notifications()');
n = await notified();
check('old behaviour restored (in-progress job told again)', n.includes(J.inProgress), n);
check('service_role still allowed after rollback', (await grant('service_role')) === true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
