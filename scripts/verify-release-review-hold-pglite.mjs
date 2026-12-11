/* scripts/verify-release-review-hold-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261209120000_release_review_hold.sql on an in-process
 * PostgreSQL (PGlite): the hold rule and its boundaries, the config values, the
 * held-bounty release/refund guard, the admin decisions and their audit rows,
 * the ops alerts, grants, and the rollback.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-release-review-hold-pglite.mjs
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

const NAME = '20261209120000_release_review_hold';
const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/${NAME}.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/staging/${NAME}.down.sql`, 'utf8');

let pass = 0,
  fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('  ok  ', name);
  } else {
    fail++;
    console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : '');
  }
}

const db = await PGlite.create();
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
async function errorOf(sql, params) {
  try {
    await db.query(sql, params);
    return null;
  } catch (e) {
    return { code: e.code, message: e.message };
  }
}
/** Runs as a Supabase API role with the given user's claims. */
async function asRole(role, userId, sql, params) {
  await db.exec(
    `SELECT set_config('request.jwt.claims', '${JSON.stringify(
      userId
        ? { sub: userId, app_metadata: { role: userId.startsWith('ad') ? 'admin' : 'user' } }
        : {}
    )}', false); SET ROLE ${role};`
  );
  try {
    return { rows: (await db.query(sql, params)).rows, error: null };
  } catch (e) {
    return { rows: [], error: { code: e.code, message: e.message } };
  } finally {
    await db.exec('RESET ROLE');
  }
}

// ─── A minimal copy of what the migration touches ──────────────────────────
await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY, created_at timestamptz NOT NULL,
  raw_app_meta_data jsonb DEFAULT '{}'::jsonb, deleted_at timestamptz, banned_until timestamptz);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid $$;
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT COALESCE(current_setting('request.jwt.claims', true)::jsonb -> 'app_metadata' ->> 'role', '') = 'admin'
     AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid() AND u.raw_app_meta_data ->> 'role' = 'admin') $$;

CREATE TYPE public.wallet_tx_type_enum AS ENUM ('escrow','release','refund','deposit','withdrawal');
CREATE TYPE public.wallet_tx_status_enum AS ENUM ('pending','completed','failed');
CREATE TYPE public.bounty_status_enum AS ENUM ('open','in_progress','completed','cancelled');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, username text, display_name text);
CREATE TABLE public.bounties (id uuid PRIMARY KEY, title text, status public.bounty_status_enum DEFAULT 'in_progress',
  completed_at timestamptz);
CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, bounty_id uuid,
  type public.wallet_tx_type_enum, status public.wallet_tx_status_enum DEFAULT 'completed', amount numeric(12,2),
  metadata jsonb DEFAULT '{}'::jsonb, stripe_payment_intent_id text, created_at timestamptz DEFAULT now());
CREATE TABLE public.bounty_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, status text);
CREATE TABLE public.bounty_v3_funding (bounty_id uuid PRIMARY KEY, state text);
CREATE TABLE public.completion_submissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid,
  status text, submitted_at timestamptz DEFAULT now(), reviewed_at timestamptz);
CREATE TABLE public.ops_alerts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), alert_key text NOT NULL,
  severity text, summary text, detail jsonb, opened_at timestamptz DEFAULT now(), last_notified_at timestamptz,
  notify_count integer DEFAULT 0, cleared_at timestamptz, resolved_at timestamptz, resolved_by uuid, resolution_note text);
CREATE UNIQUE INDEX ops_alerts_one_open_per_key ON public.ops_alerts (alert_key) WHERE resolved_at IS NULL;
CREATE TABLE public.admin_action_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), admin_user_id uuid NOT NULL,
  action_type text NOT NULL, target_user_id uuid NOT NULL, amount numeric(12,2), reason text NOT NULL,
  result text NOT NULL CHECK (result IN ('success','failure')), metadata jsonb, created_at timestamptz DEFAULT now());
CREATE TABLE public.pages (title text, severity text);
CREATE FUNCTION public.fn_notify_admins(p_type text, p_severity text, p_title text, p_body text,
  p_data jsonb DEFAULT '{}'::jsonb, p_bounty_id uuid DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS
  $$ INSERT INTO public.pages VALUES (p_title, p_severity) RETURNING '{"recipients":1}'::jsonb $$;
`);

await db.exec(MIGRATION);
await db.exec(MIGRATION); // idempotent
check('migration applies twice', true);

// ─── Fixtures ──────────────────────────────────────────────────────────────
const ADMIN = 'ad000000-0000-4000-8000-000000000001';
const NEW_A = '00000000-0000-4000-8000-0000000000a1';
const NEW_B = '00000000-0000-4000-8000-0000000000b1';
const OLD_A = '00000000-0000-4000-8000-0000000000a2';
const OLD_B = '00000000-0000-4000-8000-0000000000b2';
for (const [id, age, role] of [
  [ADMIN, '400 days', 'admin'],
  [NEW_A, '1 day', 'user'],
  [NEW_B, '2 days', 'user'],
  [OLD_A, '90 days', 'user'],
  [OLD_B, '90 days', 'user'],
]) {
  await q(
    `INSERT INTO auth.users (id, created_at, raw_app_meta_data) VALUES ($1, now() - $2::interval, $3)`,
    [id, age, JSON.stringify({ role })]
  );
  await q(`INSERT INTO public.profiles VALUES ($1, $2, NULL)`, [id, id.slice(-2)]);
}

let n = 0;
async function bounty() {
  const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  await q(`INSERT INTO public.bounties (id, title) VALUES ($1, 'job')`, [id]);
  await q(`INSERT INTO public.completion_submissions (bounty_id, status) VALUES ($1, 'pending')`, [
    id,
  ]);
  return id;
}
const evaluate = async (b, poster, hunter, gross, ago, rail = 'v1') =>
  (
    await one(
      `SELECT public.fn_evaluate_release_hold($1,$2,$3,$4,
         CASE WHEN $5::text IS NULL THEN NULL ELSE now() - $5::interval END, $6) AS r`,
      [b, poster, hunter, gross, ago, rail]
    )
  ).r;
const alerts = async b =>
  q(`SELECT alert_key, cleared_at, resolved_at FROM public.ops_alerts WHERE alert_key LIKE '%' || $1`, [
    b,
  ]);

console.log('\n--- the rule');
const fast = await bounty();
let r = await evaluate(fast, NEW_A, NEW_B, 300, '8 minutes');
check('$300 within minutes of funding is held', r.decision === 'hold', r);
let row = await one(`SELECT * FROM public.release_reviews WHERE bounty_id = $1`, [fast]);
check('queue row is release_pending', row.status === 'release_pending', row.status);
check('queue row carries a Radar level', row.radar_risk_level === 'unknown', row.radar_risk_level);
let a = await alerts(fast);
check(
  'one held ops alert, not cleared',
  a.length === 1 && a[0].alert_key.startsWith('release-held:') && a[0].cleared_at === null,
  a
);
check(
  'admins were paged at high',
  (await q(`SELECT * FROM public.pages WHERE severity = 'high' AND title LIKE '%held%'`)).length === 1
);
r = await evaluate(fast, NEW_A, NEW_B, 300, '3 hours');
check('asking again later does not slip through', r.decision === 'hold', r);
check('and does not alert twice', (await alerts(fast)).length === 1);

const small = await bounty();
check('$40 passes', (await evaluate(small, NEW_A, NEW_B, 40, '1 minute')).decision === 'release');
check('$40 raises nothing', (await alerts(small)).length === 0);
check(
  '$99.99 passes',
  (await evaluate(await bounty(), NEW_A, NEW_B, 99.99, '1 minute')).decision === 'release'
);
check(
  '$100 is held',
  (await evaluate(await bounty(), OLD_A, OLD_B, 100, '1 minute')).decision === 'hold'
);

const established = await bounty();
check(
  '$300 funded 2 hours ago between established accounts passes',
  (await evaluate(established, OLD_A, OLD_B, 300, '2 hours')).decision === 'release'
);
a = await alerts(established);
check(
  '...and still raises a large-release alert, inserted cleared',
  a.length === 1 && a[0].alert_key.startsWith('release-large:') && a[0].cleared_at !== null,
  a
);
check('no queue row for it', !(await one(`SELECT 1 FROM public.release_reviews WHERE bounty_id = $1`, [established])));
const mid = await bounty();
await evaluate(mid, OLD_A, OLD_B, 249.99, '2 hours');
check('$249.99 passes without an alert', (await alerts(mid)).length === 0);
check(
  '61 minutes passes',
  (await evaluate(await bounty(), OLD_A, OLD_B, 150, '61 minutes')).decision === 'release'
);
check(
  '59 minutes is held',
  (await evaluate(await bounty(), OLD_A, OLD_B, 150, '59 minutes')).decision === 'hold'
);
check(
  'unknown funding time is held',
  (await evaluate(await bounty(), OLD_A, OLD_B, 150, null)).decision === 'hold'
);

console.log('\n--- Radar history');
check(
  'new accounts, 2h, no Radar history: passes',
  (await evaluate(await bounty(), NEW_A, NEW_B, 150, '2 hours')).decision === 'release'
);
await q(
  `SELECT public.fn_record_radar_outcome($1,'ch_normal','pi_1','wallet_deposit',150,'authorized','normal',10,NULL,now(),'webhook')`,
  [NEW_A]
);
check(
  'a normal-risk charge is not history',
  (await evaluate(await bounty(), NEW_A, NEW_B, 150, '2 hours')).decision === 'release'
);
await q(
  `SELECT public.fn_record_radar_outcome($1,'ch_block','pi_2','wallet_deposit',500,'blocked','highest',90,'highest_risk_level',now(),'webhook')`,
  [NEW_B]
);
const radar = await bounty();
r = await evaluate(radar, NEW_A, NEW_B, 150, '2 hours');
check('new accounts with a blocked charge on either side are held', r.decision === 'hold', r);
row = await one(`SELECT * FROM public.release_reviews WHERE bounty_id = $1`, [radar]);
check('worst Radar level is on the row', row.radar_risk_level === 'highest', row.radar_risk_level);
check('reason recorded', row.reasons.join() === 'new_accounts_with_radar_history', row.reasons);
check(
  'one old account: Radar history alone does not hold',
  (await evaluate(await bounty(), OLD_A, NEW_B, 150, '2 hours')).decision === 'release'
);

console.log('\n--- thresholds are config');
await q(`UPDATE public.release_review_config SET hold_min_amount = 20, alert_min_amount = 30`);
const cfg = await bounty();
check('lowered threshold holds $40', (await evaluate(cfg, OLD_A, OLD_B, 40, '1 minute')).decision === 'hold');
await q(`UPDATE public.release_review_config SET hold_min_amount = 100, alert_min_amount = 250`);
check('an existing hold survives a threshold change', (await evaluate(cfg, OLD_A, OLD_B, 40, '1 minute')).decision === 'hold');
await q(`UPDATE public.release_review_config SET hold_enabled = false`);
check('switched off: new releases pass', (await evaluate(await bounty(), OLD_A, OLD_B, 150, '1 minute')).decision === 'release');
check('switched off: existing holds stay', (await evaluate(fast, NEW_A, NEW_B, 300, '1 minute')).decision === 'hold');
await q(`UPDATE public.release_review_config SET hold_enabled = true`);

console.log('\n--- held money cannot move (v1)');
const insertTx = (b, type, meta = {}, status = 'completed') =>
  errorOf(
    `INSERT INTO public.wallet_transactions (user_id, bounty_id, type, status, amount, metadata)
     VALUES ($1, $2, $3, $4, 276, $5)`,
    [NEW_B, b, type, status, JSON.stringify(meta)]
  );
let e = await insertTx(fast, 'release');
check('release insert refused', e?.message === 'release_held_for_review', e);
e = await insertTx(fast, 'refund');
check('refund insert refused (cancel cannot take it back)', e?.message === 'release_held_for_review', e);
check('a failed row can still be recorded', (await insertTx(fast, 'release', {}, 'failed')) === null);
check('an unheld bounty is untouched', (await insertTx(small, 'release')) === null);
const disputed = await bounty();
await evaluate(disputed, NEW_A, NEW_B, 300, '5 minutes');
check('admin dispute resolution may settle it', (await insertTx(disputed, 'refund', { dispute_id: 7 })) === null);
check(
  '...and closes the review and its alert',
  (await one(`SELECT status FROM public.release_reviews WHERE bounty_id = $1`, [disputed])).status === 'superseded' &&
    (await alerts(disputed))[0].resolved_at !== null
);

console.log('\n--- who may do what');
const idOf = async b => (await one(`SELECT id FROM public.release_reviews WHERE bounty_id = $1`, [b])).id;
const fastId = await idOf(fast);
for (const [role, user] of [['anon', null], ['authenticated', NEW_A]]) {
  const x = await asRole(role, user, `SELECT public.fn_evaluate_release_hold($1,$2,$3,5,now(),'v1')`, [fast, NEW_A, NEW_B]);
  check(`${role} cannot call the hold check`, x.error?.code === '42501', x.error);
  const y = await asRole(role, user, `SELECT public.fn_approve_release_review($1,$2,$3,ARRAY['v1'])`, [fastId, ADMIN, fast]);
  check(`${role} cannot call approve`, y.error?.code === '42501', y.error);
}
let x = await asRole('authenticated', NEW_A, `SELECT public.admin_release_reviews()`);
check('a user cannot list the queue', x.error?.message === 'admin_only', x.error);
x = await asRole('authenticated', NEW_A, `SELECT * FROM public.release_reviews`);
check('a user sees no queue rows', x.rows.length === 0);
x = await asRole('authenticated', NEW_B, `SELECT * FROM public.payment_radar_outcomes`);
check('a payer cannot read their Radar level', x.rows.length === 0);
x = await asRole('authenticated', NEW_A, `SELECT public.admin_reject_release_review($1,'no')`, [fastId]);
check('a user cannot reject', x.error?.message === 'admin_only', x.error);
x = await asRole('authenticated', ADMIN, `UPDATE public.release_review_config SET hold_enabled = false`);
check('an admin cannot switch the check off through the API', x.error?.code === '42501', x.error);
x = await asRole('authenticated', ADMIN, `SELECT public.admin_release_reviews() AS r`);
check('an admin lists the queue', Array.isArray(x.rows[0]?.r) && x.rows[0].r[0].status === 'release_pending', x.error);
x = await asRole('authenticated', ADMIN, `SELECT public.admin_user_radar_history($1) AS r`, [NEW_B]);
check('an admin reads a user’s Radar history', x.rows[0]?.r?.summary?.blocked === 1, x.error ?? x.rows);

console.log('\n--- reject');
x = await asRole('authenticated', ADMIN, `SELECT public.admin_reject_release_review($1,'  ')`, [fastId]);
check('reject needs a reason', x.error?.message === 'reason_required', x.error);
const txBefore = (await one(`SELECT count(*)::int AS n FROM public.wallet_transactions`)).n;
x = await asRole('authenticated', ADMIN, `SELECT public.admin_reject_release_review($1,'Suspected collusion')`, [fastId]);
check('admin rejects', x.error === null, x.error);
row = await one(`SELECT * FROM public.release_reviews WHERE id = $1`, [fastId]);
check('reason stored', row.status === 'rejected' && row.decision_reason === 'Suspected collusion');
check('reject writes no money row (no refund)', (await one(`SELECT count(*)::int AS n FROM public.wallet_transactions`)).n === txBefore);
check(
  'reject is in admin_action_log',
  (await q(`SELECT * FROM public.admin_action_log WHERE action_type = 'release_review_reject' AND reason = 'Suspected collusion'`)).length === 1
);
check('funds stay held after reject', (await insertTx(fast, 'refund'))?.message === 'release_held_for_review');
check('the hold check answers rejected', (await evaluate(fast, NEW_A, NEW_B, 300, '2 days')).decision === 'rejected');

console.log('\n--- approve');
const ok = await bounty();
await evaluate(ok, OLD_A, OLD_B, 300, '5 minutes');
const okId = await idOf(ok);
const approve = (reviewId, admin, b, rails = "ARRAY['v1']") =>
  errorOf(`SELECT public.fn_approve_release_review($1,$2,$3,${rails})`, [reviewId, admin, b]);
check('a non-admin id is refused', (await approve(okId, OLD_A, ok))?.message === 'admin_only');
check('a wrong bounty is refused', (await approve(okId, ADMIN, small))?.message === 'release_review_not_found');
check('a wrong rail is refused', (await approve(okId, ADMIN, ok, "ARRAY['v2']"))?.message === 'release_review_not_found');
const own = await bounty();
await evaluate(own, ADMIN, OLD_B, 300, '5 minutes');
check('an admin cannot approve their own bounty', (await approve(await idOf(own), ADMIN, own))?.message === 'release_review_own_bounty');
check('admin approves', (await approve(okId, ADMIN, ok)) === null);
check('approving again (retry) is allowed', (await approve(okId, ADMIN, ok)) === null);
check(
  'one audit row for it',
  (await q(`SELECT * FROM public.admin_action_log WHERE action_type = 'release_review_approve' AND metadata ->> 'bounty_id' = $1`, [ok])).length === 1
);
check('the hold check now says release', (await evaluate(ok, OLD_A, OLD_B, 300, '5 minutes')).decision === 'release');
check('the release row is accepted', (await insertTx(ok, 'release', { platform_fee: 24 })) === null);
check('no second ops alert for the approved release', (await alerts(ok)).length === 1);
await q(`SELECT public.fn_finish_reviewed_release($1)`, [okId]);
check(
  'work approved and bounty completed',
  (await one(`SELECT status FROM public.completion_submissions WHERE bounty_id = $1`, [ok])).status === 'approved' &&
    (await one(`SELECT status FROM public.bounties WHERE id = $1`, [ok])).status === 'completed'
);
check('a settled review cannot be approved again', (await approve(okId, ADMIN, ok))?.message === 'release_review_already_settled');

const v2 = await bounty();
await q(`INSERT INTO public.bounty_payments (bounty_id, status) VALUES ($1, 'captured')`, [v2]);
await evaluate(v2, OLD_A, OLD_B, 300, '5 minutes', 'v2');
const v2Id = await idOf(v2);
await approve(v2Id, ADMIN, v2, "ARRAY['v2','v3']");
await q(`SELECT public.fn_finish_reviewed_release($1)`, [v2Id]);
check('v2 is not completed before Stripe confirms', (await one(`SELECT status FROM public.bounties WHERE id = $1`, [v2])).status === 'in_progress');
await q(`UPDATE public.bounty_payments SET status = 'released' WHERE bounty_id = $1`, [v2]);
check('v2 completes on confirmation', (await one(`SELECT status FROM public.bounties WHERE id = $1`, [v2])).status === 'completed');

const changed = await bounty();
await evaluate(changed, OLD_A, OLD_B, 150, '5 minutes');
await approve(await idOf(changed), ADMIN, changed);
check('an approval does not cover a bigger amount', (await evaluate(changed, OLD_A, OLD_B, 900, '5 minutes')).decision === 'hold');

console.log('\n--- large releases that bypass the check (dispute resolution)');
const bypass = await bounty();
await insertTx(bypass, 'release', { dispute_id: 3 });
check('still alert', (await alerts(bypass)).length === 1);

console.log('\n--- paging failure never undoes a hold');
await db.exec(`CREATE OR REPLACE FUNCTION public.fn_notify_admins(p_type text, p_severity text, p_title text, p_body text,
  p_data jsonb DEFAULT '{}'::jsonb, p_bounty_id uuid DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'paging is down'; END $$;`);
const noPage = await bounty();
check('still held', (await evaluate(noPage, OLD_A, OLD_B, 300, '5 minutes')).decision === 'hold');
check('queue row exists', Boolean(await idOf(noPage)));

console.log('\n--- rollback');
await db.exec(ROLLBACK);
check('after rollback a held bounty settles normally', (await insertTx(noPage, 'release')) === null);
check('review history is kept', (await one(`SELECT count(*)::int AS n FROM public.release_reviews`)).n > 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
