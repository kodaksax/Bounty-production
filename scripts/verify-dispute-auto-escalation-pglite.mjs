/* scripts/verify-dispute-auto-escalation-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261210120000_dispute_auto_escalation.sql
 *
 * Real from the repo: the escalation migration, the admin-notify trigger
 * (20261208130000) and enforce_dispute_audit_log_actor (20261001120000), the
 * guard that rejects audit rows from a session with no signed-in user.
 * Stubbed: fn_notify_admins, cron.schedule, record_job_heartbeat, auth.*.
 * Column types match the staging catalog (2026-12-10).
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-dispute-auto-escalation-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (f) => fs.readFileSync(`${REPO}/supabase/migrations/${f}`, 'utf8').replace(/\r\n/g, '\n');
const MIGRATION = read('20261210120000_dispute_auto_escalation.sql');
const NOTIFY = read('20261208130000_admin_notify_on_report_and_dispute_escalation.sql');
const LOCKDOWN = read('20261001120000_dispute_authorization_lockdown.sql');
const ACTOR_FN = LOCKDOWN.match(
  /CREATE OR REPLACE FUNCTION public\.enforce_dispute_audit_log_actor\(\)[\s\S]*?\n\$\$;/
)[0];

const B1 = '10000000-0000-0000-0000-000000000001';
const U1 = '20000000-0000-0000-0000-000000000001';

const SCHEMA = `
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS
  $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS
  $$ SELECT nullif(current_setting('request.jwt.claim.role', true), '') $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;

CREATE TABLE public.bounties (id uuid PRIMARY KEY, title text);
CREATE TABLE public.reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), content_type text,
  content_id uuid, reason text, status text);
CREATE TABLE public.bounty_disputes (
  id serial PRIMARY KEY, bounty_id uuid, initiator_id uuid NOT NULL,
  status varchar NOT NULL DEFAULT 'open', reason text, escalated boolean DEFAULT false,
  hold_amount numeric NOT NULL DEFAULT 0,
  created_at timestamp DEFAULT now(), updated_at timestamptz DEFAULT now(), last_activity_at timestamptz);
CREATE TABLE public.dispute_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id integer NOT NULL REFERENCES public.bounty_disputes(id),
  action text NOT NULL, actor_id uuid, actor_type text NOT NULL CHECK (actor_type IN ('user','admin','system')),
  details jsonb, created_at timestamptz NOT NULL DEFAULT now());

${ACTOR_FN}
CREATE TRIGGER trg_enforce_dispute_audit_log_actor BEFORE INSERT ON public.dispute_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.enforce_dispute_audit_log_actor();

CREATE TABLE public.notify_calls (n serial, p_type text, p_data jsonb);
CREATE TABLE public.notify_mode (fail boolean);
INSERT INTO public.notify_mode VALUES (false);
CREATE FUNCTION public.fn_notify_admins(p_type text, p_severity text, p_title text, p_body text,
  p_data jsonb DEFAULT '{}'::jsonb, p_bounty_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT fail FROM public.notify_mode) THEN RAISE EXCEPTION 'simulated paging failure'; END IF;
  INSERT INTO public.notify_calls (p_type, p_data) VALUES (p_type, p_data);
  RETURN '{}'::jsonb;
END $$;

CREATE TABLE public.job_health_expectations (job_name text PRIMARY KEY, max_silence interval NOT NULL,
  probe_sql text, description text NOT NULL);
CREATE TABLE public.job_health (job_name text);
CREATE FUNCTION public.record_job_heartbeat(p_job_name text) RETURNS void LANGUAGE sql AS
  $$ INSERT INTO public.job_health VALUES (p_job_name) $$;

CREATE SCHEMA cron;
CREATE TABLE cron.job (jobname text PRIMARY KEY, schedule text, command text);
CREATE FUNCTION cron.schedule(n text, s text, c text) RETURNS bigint LANGUAGE sql AS
  $$ INSERT INTO cron.job VALUES (n, s, c)
     ON CONFLICT (jobname) DO UPDATE SET schedule = excluded.schedule, command = excluded.command;
     SELECT 1::bigint $$;

INSERT INTO public.bounties VALUES ('${B1}', 'Mow my lawn');
`;

const results = [];
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
};

const db = new PGlite();
await db.exec(SCHEMA);
await db.exec(NOTIFY);
await db.exec(MIGRATION);
await db.exec(MIGRATION); // idempotent re-apply

const q = async (sql) => (await db.query(sql)).rows;
const run = async () => (await q('SELECT public.fn_escalate_unresolved_disputes() AS n'))[0].n;
const add = async (status, days, escalated = 'false') =>
  (
    await q(`INSERT INTO public.bounty_disputes (bounty_id, initiator_id, status, escalated, hold_amount, created_at)
             VALUES ('${B1}', '${U1}', '${status}', ${escalated}, 25,
                     timezone('utc', now()) - interval '${days} days') RETURNING id`)
  )[0].id;

console.log('\n== which disputes escalate ==');
const open15 = await add('open', 15);
const review30 = await add('under_review', 30);
const nullFlag = await add('open', 20, 'NULL');
const open13 = await add('open', 13);
const done = await add('resolved_hunter_wins', 60);
const closed = await add('closed', 60);
const chargeback = await add('stripe_dispute', 60);
const already = await add('open', 60, 'true');

// The real guard must refuse a no-JWT session, or the checks below prove nothing.
let refused = false;
try {
  await db.exec(`INSERT INTO public.dispute_audit_log (dispute_id, action, actor_type)
                 VALUES (${open15}, 'escalated', 'system')`);
} catch { refused = true; }
check('control: the audit guard refuses a session with no signed-in user', refused, true);

check('escalates the three that are due', await run(), 3);
const flagged = (await q('SELECT id FROM public.bounty_disputes WHERE escalated IS TRUE ORDER BY id')).map((r) => r.id);
check('  open, under_review and NULL flag; not 13 days, closed or chargeback', flagged, [open15, review30, nullFlag, already]);
const kept = await q('SELECT count(*)::int AS n FROM public.bounty_disputes WHERE hold_amount = 25');
check('  no status or hold changed', [kept[0].n, (await q(`SELECT status FROM public.bounty_disputes WHERE id = ${open15}`))[0].status], [8, 'open']);
check('  the 13-day, resolved, closed and chargeback rows are untouched',
  (await q(`SELECT count(*)::int AS n FROM public.bounty_disputes WHERE id IN (${open13},${done},${closed},${chargeback}) AND escalated IS FALSE`))[0].n, 4);

const log = await q('SELECT dispute_id, action, actor_type, actor_id FROM public.dispute_audit_log ORDER BY dispute_id');
check('  one system audit row each', log.map((r) => [r.dispute_id, r.action, r.actor_type, r.actor_id]),
  [open15, review30, nullFlag].map((id) => [id, 'escalated', 'system', null]));
const calls = await q('SELECT p_type, p_data FROM public.notify_calls ORDER BY n');
check('  admins notified once per newly escalated dispute',
  calls.map((c) => [c.p_type, c.p_data.disputeId]).sort((a, b) => a[1] - b[1]),
  [open15, review30, nullFlag].map((id) => ['dispute_escalated', id]));

console.log('\n== second run ==');
check('nothing left to escalate', await run(), 0);
check('  no second notification', (await q('SELECT count(*)::int AS n FROM public.notify_calls'))[0].n, 3);

console.log('\n== role claim is put back ==');
await db.exec('BEGIN');
await db.exec(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
await run();
check('the caller\'s claim survives the run', (await q('SELECT auth.role() AS r'))[0].r, 'authenticated');
await db.exec('COMMIT');
await run();
check('no claim is left behind in a cron-like session', (await q('SELECT auth.role() AS r'))[0].r, null);

console.log('\n== paging failure ==');
const late = await add('open', 40);
await db.exec('UPDATE public.notify_mode SET fail = true');
check('still escalates when paging fails', await run(), 1);
check('  flag saved', (await q(`SELECT escalated FROM public.bounty_disputes WHERE id = ${late}`))[0].escalated, true);

console.log('\n== schedule and privileges ==');
const job = await q('SELECT * FROM cron.job');
check('one daily job', [job.length, job[0].jobname, job[0].schedule], [1, 'escalate-unresolved-disputes-daily', '15 14 * * *']);
await db.exec(job[0].command);
check('  the scheduled command runs and records a heartbeat',
  (await q('SELECT job_name FROM public.job_health'))[0].job_name, 'escalate-unresolved-disputes-daily');
check('  health expectation registered',
  (await q('SELECT count(*)::int AS n FROM public.job_health_expectations'))[0].n, 1);
for (const role of ['anon', 'authenticated', 'service_role']) {
  const [r] = await q(`SELECT has_function_privilege('${role}', 'public.fn_escalate_unresolved_disputes()', 'EXECUTE') AS x`);
  check(`${role} EXECUTE`, r.x, role === 'service_role');
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
