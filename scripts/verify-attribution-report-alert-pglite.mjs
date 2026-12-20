/* scripts/verify-attribution-report-alert-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261215150000_attribution_write_alert.sql
 *   docs/analytics/poster-by-source.sql (run exactly as committed)
 *
 * Real from the repo: the migration under test and its rollback, the ops-alert
 * tables (20260925120000) and the live checker and paging text
 * (20261208042910). Stubbed: fn_notify_admins, which records each page.
 * Table columns match the staging catalog (2026-12-15).
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-attribution-report-alert-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(
  process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url
);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = f => fs.readFileSync(path.join(REPO, f), 'utf8').replace(/\r\n/g, '\n');
function between(text, start, end) {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error(`section not found: ${start} … ${end}`);
  return text.slice(a, b);
}

const MIGRATION = read('supabase/migrations/20261215150000_attribution_write_alert.sql');
const ROLLBACK = read(
  'supabase/rollbacks/production/20261215150000_attribution_write_alert.down.sql'
);
const REPORT = read('docs/analytics/poster-by-source.sql');
const JOB_HEALTH = read('supabase/migrations/20260925120000_job_health_monitoring.sql');
const ROUTING = read('supabase/migrations/20261021230000_admin_alert_routing.sql');
const LIFECYCLE = read('supabase/migrations/20261208042910_ops_alert_lifecycle.sql');

const db = new PGlite();
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${
      ok ? '' : `  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`
    }`
  );
};

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, raw_user_meta_data jsonb DEFAULT '{}');
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{}'::jsonb $$;
CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY);

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id), created_at timestamptz NOT NULL DEFAULT now(),
  is_internal boolean NOT NULL DEFAULT false, account_status text NOT NULL DEFAULT 'active',
  onboarding_completed boolean NOT NULL DEFAULT false, primary_role text);
CREATE TABLE public.marketing_attribution (
  user_id uuid PRIMARY KEY, first_utm_source text, match_method text, match_confidence numeric,
  attributed_at timestamptz NOT NULL DEFAULT now(),
  attribution_reportable boolean GENERATED ALWAYS AS (
    coalesce(match_method = 'unattributed', false) or coalesce(match_confidence, 0) >= 0.9) STORED);
CREATE TABLE public.acquisition_self_reports (
  user_id uuid PRIMARY KEY, source text NOT NULL, surface text NOT NULL,
  answered_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.bounties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, poster_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(), is_test boolean NOT NULL DEFAULT false);
CREATE TABLE public.bounty_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, event_type text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}');

CREATE TABLE public.pages (n serial, severity text, title text, body text);
CREATE FUNCTION public.fn_notify_admins(p_type text, p_severity text, p_title text, p_body text,
  p_data jsonb DEFAULT '{}'::jsonb, p_bounty_id uuid DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  INSERT INTO public.pages (severity, title, body) VALUES (p_severity, p_title, p_body);
  SELECT '{"recipients": 1}'::jsonb $$;
`);
await db.exec(between(JOB_HEALTH, '-- 2. Tables', '-- 3. Heartbeat writer'));
await db.exec(
  between(
    ROUTING,
    'ALTER TABLE public.ops_alerts\n',
    'CREATE OR REPLACE FUNCTION public.fn_page_ops_alert'
  )
);
await db.exec(between(LIFECYCLE, '-- 1. Columns', '-- 4. Dashboard counts'));

await db.exec(MIGRATION);
await db.exec(MIGRATION); // idempotent re-apply

let seq = 0;
async function person({
  at = 'now()',
  internal = false,
  status = 'active',
  role = null,
  guest = false,
} = {}) {
  const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  await q(`INSERT INTO auth.users VALUES ($1, $2)`, [
    id,
    guest ? { source: 'bounty_checkout_web' } : {},
  ]);
  await q(
    `INSERT INTO public.profiles (id, created_at, is_internal, account_status, onboarding_completed, primary_role)
     VALUES ($1, ${at}, $2, $3, true, $4)`,
    [id, internal, status, role]
  );
  return id;
}
const attribute = (id, source, method = 'web_session', confidence = 1) =>
  q(
    `INSERT INTO public.marketing_attribution (user_id, first_utm_source, match_method, match_confidence)
     VALUES ($1, $2, $3, $4)`,
    [id, source, method, confidence]
  );
const reset = () =>
  db.exec(`TRUNCATE public.profiles, auth.users, public.marketing_attribution, public.acquisition_self_reports,
                    public.bounties, public.bounty_events, public.ops_alerts, public.pages CASCADE`);

// ─── The alert ───────────────────────────────────────────────────────────────
// CHECKED is the day the check looks at right now; DAY + hours is a time on it.
const CHECKED = (await one(`SELECT day::text AS d FROM public.fn_attribution_write_check()`)).d;
const on = hours => `('${CHECKED}'::timestamp AT TIME ZONE 'UTC') + interval '${hours} hours'`;
const healthy = async () =>
  await one(
    `SELECT healthy, probe_error FROM public.fn_check_job_health() WHERE job_name = 'attribution-writes-daily'`
  );
const alerts = async () => Number((await one(`SELECT count(*) AS n FROM public.ops_alerts`)).n);
const pages = () => q(`SELECT severity, title, body FROM public.pages ORDER BY n`);
const OK = { healthy: true, probe_error: null };
const BAD = { healthy: false, probe_error: null };

console.log('\n== alert: simulated bad day (signups, no rows) ==');
await person({ at: on(3) });
await person({ at: on(15) });
check('the check fails', await healthy(), BAD);
check('one ops alert is open', await alerts(), 1);
const paged = await pages();
check(
  'admins are paged once, as critical',
  paged.map(p => p.severity),
  ['critical']
);
check(
  'the page says what happened',
  paged[0]?.body.includes(
    `2 external signup(s) on ${CHECKED} (UTC), 0 marketing_attribution rows. Check the marketing-attribute function logs.`
  ),
  true
);
console.log(`      title: ${paged[0]?.title}\n      body:  ${paged[0]?.body}`);
await healthy();
check('the next 5-minute run does not page again', (await pages()).length, 1);

console.log('\n== alert: normal day (signups and rows) ==');
await reset();
await attribute(await person({ at: on(3) }), 'reddit');
await person({ at: on(15) });
check('one signup with a row is enough', await healthy(), OK);
check('no alert, no page', [await alerts(), (await pages()).length], [0, 0]);
await reset();
await attribute(await person({ at: on(3) }), null, 'unattributed', 0);
check("an 'unattributed' row counts: the writer ran", await healthy(), OK);

console.log('\n== alert: edges ==');
await reset();
check('a day with no signups does not fire', await healthy(), OK);
await person({ at: on(3), internal: true });
check('an internal signup does not fire', await healthy(), OK);
await person({ at: on(-0.01) });
await person({ at: on(24) });
check('signups just before and just after the day do not count', await healthy(), OK);
const late = await person({ at: on(23.99) });
check('a signup at the end of the day does', await healthy(), BAD);
await attribute(late, 'reddit');
check('a row written after midnight clears it', await healthy(), OK);
check(
  'cleared, and no second page',
  [
    (await one(`SELECT cleared_at IS NOT NULL AS c FROM public.ops_alerts`)).c,
    (await pages()).length,
  ],
  [true, 1]
);
await reset();
await person({ at: on(5), guest: true });
check('a guest-checkout-only day fires', await healthy(), BAD);
check(
  'and says it is probably not an outage',
  (await pages())[0].body.includes('probably not an outage'),
  true
);
await person({ at: on(6) });
await healthy();
check(
  'a mixed day points at the function logs',
  (await one(`SELECT summary FROM public.ops_alerts`)).summary.includes(
    '1 came from website guest checkout, which writes no row until the person signs in. Check the'
  ),
  true
);
for (const role of ['anon', 'authenticated'])
  check(
    `${role} cannot run the check`,
    (
      await one(
        `SELECT has_function_privilege($1, 'public.fn_attribution_write_check(date)', 'execute') AS x`,
        [role]
      )
    ).x,
    false
  );

// ─── The report ──────────────────────────────────────────────────────────────
console.log('\n== report ==');
await reset();
const say = (id, source) =>
  q(
    `INSERT INTO public.acquisition_self_reports (user_id, source, surface) VALUES ($1, $2, 'onboarding')`,
    [id, source]
  );
const job = async (uid, events, { test = false, at = 'now()' } = {}) => {
  const b = await one(
    `INSERT INTO public.bounties (user_id, poster_id, is_test, created_at) VALUES ($1, $1, $2, ${at}) RETURNING id`,
    [uid, test]
  );
  for (const [type, meta = {}] of events)
    await q(
      `INSERT INTO public.bounty_events (bounty_id, event_type, metadata) VALUES ($1, $2, $3)`,
      [b.id, type, meta]
    );
};
const DONE = { ledger_status: 'completed' };

const reddit = await person({ role: 'poster' });
await attribute(reddit, 'reddit');
await say(reddit, 'friend');
await job(
  reddit,
  [['payment.escrow_funded', DONE], ['application.accepted'], ['bounty.completed']],
  { at: `now() - interval '3 days'` }
);
await job(reddit, []);

const card = await person({ role: 'poster' });
await attribute(card, 'google-play', 'play_referrer');
await job(card, [['payment.record_captured'], ['bounty.accepted']]);

const failedEscrow = await person({ role: 'poster' });
await attribute(failedEscrow, null);
await job(failedEscrow, [['payment.escrow_funded', { ledger_status: 'failed' }]]);

await attribute(await person(), 'checkout.stripe.com');
await attribute(await person(), 'tiktok', 'fingerprint', 0.6);
const search = await person();
await attribute(search, null, 'unattributed', 0);
await say(search, 'app_store');
const testOnly = await person(); // no row, and only a test bounty
await job(testOnly, [['payment.escrow_funded', DONE]], { test: true });

await attribute(await person({ internal: true }), 'excluded-internal');
await attribute(await person({ status: 'suspended' }), 'excluded-suspended');
await attribute(await person({ at: `now() - interval '31 days'` }), 'excluded-old');

const report = await q(REPORT);
console.table(report);
const row = (o, s) => {
  const r = report.find(x => x.observed_source === o && x.self_reported_source === s);
  return (
    r &&
    [
      'signups',
      'signups_without_row',
      'published',
      'funded',
      'claimed',
      'completed',
      'returned',
    ].map(k => Number(r[k]))
  );
};
check(
  'observed reddit, said friend: both shown, neither changed',
  row('reddit', 'friend'),
  [1, 0, 1, 1, 1, 1, 1]
);
check(
  'a captured card payment counts as funded',
  row('play store (organic)', 'no answer'),
  [1, 0, 1, 1, 1, 0, 0]
);
check('a failed escrow does not', row('web direct', 'no answer'), [1, 0, 1, 0, 0, 0, 0]);
check(
  'Stripe, low confidence and no row are unknown; test bounty ignored',
  row('unknown', 'no answer'),
  [3, 1, 0, 0, 0, 0, 0]
);
check(
  'unknown stays unknown when the person answered',
  row('unknown', 'app_store'),
  [1, 0, 0, 0, 0, 0, 0]
);
check('internal, suspended and older accounts are left out', report.length, 5);

// ─── Rollback ────────────────────────────────────────────────────────────────
console.log('\n== rollback ==');
await person({ at: on(3) });
await healthy();
await db.exec(ROLLBACK);
check(
  'expectation and function gone, alert closed',
  await one(`SELECT (SELECT count(*)::int FROM public.job_health_expectations WHERE job_name = 'attribution-writes-daily') AS e,
                    to_regprocedure('public.fn_attribution_write_check(date)') IS NULL AS f,
                    (SELECT count(*)::int FROM public.ops_alerts WHERE resolved_at IS NULL) AS a`),
  { e: 0, f: true, a: 0 }
);

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
