/* scripts/verify-admin-notify-triggers-pglite.mjs
 *
 * SEC-08: functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261208130000_admin_notify_on_report_and_dispute_escalation.sql
 *
 * public.fn_notify_admins is stubbed (it needs vault + pg_net): the stub
 * records every call, and can be told to raise. What is proved here is WHEN
 * the triggers call it and with WHAT; the real outbox / admin_alert_deliveries
 * rows are checked on staging (see the PR).
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-admin-notify-triggers-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const MIGRATION = fs.readFileSync(
  `${REPO}/supabase/migrations/20261208130000_admin_notify_on_report_and_dispute_escalation.sql`,
  'utf8'
);

const B1 = '10000000-0000-0000-0000-000000000001';
const GONE = '10000000-0000-0000-0000-0000000000ff';
const U1 = '20000000-0000-0000-0000-000000000001';

const SCHEMA = `
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
CREATE TABLE public.bounties (id uuid PRIMARY KEY, title text);
CREATE TABLE public.reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), reporter_id uuid, content_type text, content_id uuid,
  reason text, details text, status text DEFAULT 'pending');
CREATE TABLE public.bounty_disputes (
  id serial PRIMARY KEY, bounty_id uuid, initiator_id uuid NOT NULL, status text DEFAULT 'open',
  reason text, escalated boolean, last_activity_at timestamptz);

CREATE TABLE public.notify_calls (n serial, p_type text, p_severity text, p_title text, p_body text, p_data jsonb, p_bounty_id uuid);
CREATE TABLE public.notify_mode (fail boolean);
INSERT INTO public.notify_mode VALUES (false);
-- Same signature as the real function (20261021230000_admin_alert_routing.sql).
CREATE FUNCTION public.fn_notify_admins(p_type text, p_severity text, p_title text, p_body text,
  p_data jsonb DEFAULT '{}'::jsonb, p_bounty_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT fail FROM public.notify_mode) THEN RAISE EXCEPTION 'simulated paging failure'; END IF;
  INSERT INTO public.notify_calls (p_type,p_severity,p_title,p_body,p_data,p_bounty_id)
  VALUES (p_type,p_severity,p_title,p_body,p_data,p_bounty_id);
  RETURN jsonb_build_object('recipients', 1);
END $$;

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
await db.exec(MIGRATION);
await db.exec(MIGRATION); // idempotent re-apply
const calls = async () => (await db.query('SELECT * FROM public.notify_calls ORDER BY n')).rows;
const reset = () => db.exec('TRUNCATE public.notify_calls');

console.log('\n== reports ==');
await db.exec(`INSERT INTO public.reports (reporter_id, content_type, content_id, reason, details)
               VALUES ('${U1}', 'bounty', '${B1}', 'fraud', 'zebra-unique-reporter-text')`);
let c = await calls();
check('a fraud report pages admins once', c.length, 1);
check('  type is moderation_alert (allowed by notifications_type_check)', c[0]?.p_type, 'moderation_alert');
check('  fraud is high severity', c[0]?.p_severity, 'high');
check('  bounty id is carried for a job report', c[0]?.p_bounty_id, B1);
check('  reporter free text is NOT put in the page', /zebra-unique/.test(JSON.stringify(c[0] ?? {})), false);
check('  copy uses the app words ("job")', c[0]?.p_body, 'A job was reported for a scam.');
await reset();

await db.exec(`INSERT INTO public.reports (reporter_id, content_type, content_id, reason)
               VALUES ('${U1}', 'profile', '${U1}', 'spam')`);
c = await calls();
check('a spam report on a person pages at medium', [c.length, c[0]?.p_severity, c[0]?.p_bounty_id], [1, 'medium', null]);
await reset();

await db.exec(`INSERT INTO public.reports (reporter_id, content_type, content_id, reason)
               VALUES ('${U1}', 'bounty', '${GONE}', 'harassment')`);
c = await calls();
check('a report on a deleted job still pages, without a bounty id (no FK risk)', [c.length, c[0]?.p_bounty_id], [1, null]);
await reset();

await db.exec(`INSERT INTO public.reports (reporter_id, content_type, content_id, reason, status)
               VALUES ('${U1}', 'bounty', '${B1}', 'spam', 'dismissed')`);
check('a report inserted already closed does not page', (await calls()).length, 0);

console.log('\n== disputes ==');
await db.exec(`INSERT INTO public.bounty_disputes (bounty_id, initiator_id, reason, escalated)
               VALUES ('${B1}', '${U1}', 'Never showed up', false)`);
check('opening a dispute does NOT page here (insert already pages via trust review)', (await calls()).length, 0);

await db.exec(`UPDATE public.bounty_disputes SET status = 'under_review' WHERE id = 1`);
check('a non-escalation update does not page', (await calls()).length, 0);

await db.exec(`UPDATE public.bounty_disputes SET escalated = true WHERE id = 1`);
c = await calls();
check('escalating (false -> true) pages once', c.length, 1);
check('  type dispute_escalated, severity high', [c[0]?.p_type, c[0]?.p_severity], ['dispute_escalated', 'high']);
check('  carries dispute id and bounty id', [c[0]?.p_data?.disputeId, c[0]?.p_bounty_id], [1, B1]);

await db.exec(`UPDATE public.bounty_disputes SET escalated = true, last_activity_at = now() WHERE id = 1`);
check('re-escalating an already escalated dispute does not page again', (await calls()).length, 1);

await reset();
await db.exec(`INSERT INTO public.bounty_disputes (bounty_id, initiator_id, escalated) VALUES ('${B1}', '${U1}', NULL)`);
await db.exec(`UPDATE public.bounty_disputes SET escalated = true WHERE id = 2`);
check('NULL -> true counts as an escalation', (await calls()).length, 1);

console.log('\n== failure isolation (negative control) ==');
await reset();
await db.exec(`UPDATE public.notify_mode SET fail = true`);
let threw = false;
try {
  await db.exec(`INSERT INTO public.reports (reporter_id, content_type, content_id, reason)
                 VALUES ('${U1}', 'bounty', '${B1}', 'fraud')`);
} catch { threw = true; }
check('a paging failure never blocks filing a report', threw, false);
check('  and the report row is saved', (await db.query(`SELECT count(*)::int n FROM public.reports WHERE reason='fraud'`)).rows[0].n, 2);
threw = false;
try {
  await db.exec(`INSERT INTO public.bounty_disputes (bounty_id, initiator_id, escalated) VALUES ('${B1}', '${U1}', false)`);
  await db.exec(`UPDATE public.bounty_disputes SET escalated = true WHERE id = 3`);
} catch { threw = true; }
check('a paging failure never blocks escalating a dispute', threw, false);
check('  and the flag is saved', (await db.query(`SELECT escalated FROM public.bounty_disputes WHERE id = 3`)).rows[0].escalated, true);
await db.exec(`UPDATE public.notify_mode SET fail = false`);

console.log('\n== privileges (negative control) ==');
for (const fn of ['trg_fn_reports_notify_admins()', 'trg_fn_bounty_disputes_notify_admins_escalated()']) {
  for (const role of ['anon', 'authenticated']) {
    const r = await db.query(`SELECT has_function_privilege('${role === 'public' ? 'anon' : role}', 'public.${fn}', 'EXECUTE') AS x`);
    check(`${role} cannot EXECUTE ${fn}`, r.rows[0].x, false);
  }
}
const sd = await db.query(`SELECT proname, prosecdef, proconfig::text cfg FROM pg_proc
  WHERE proname IN ('trg_fn_reports_notify_admins','trg_fn_bounty_disputes_notify_admins_escalated') ORDER BY 1`);
check('both are SECURITY DEFINER with a pinned search_path',
  sd.rows.every((r) => r.prosecdef && /search_path/.test(r.cfg)), true);

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
