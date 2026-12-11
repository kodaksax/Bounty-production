/* scripts/verify-admin-legacy-id-queue-pglite.mjs
 *
 * UX-01: functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261208140000_admin_legacy_id_queue.sql
 *
 * The REAL send_system_notification body is extracted from
 * 20261013120000_system_notification_caller_guard.sql and run, so "an admin
 * JWT may send verification_rejected" and the notifications + outbox rows are
 * proved against the production function, not a stub. is_admin() and
 * admin_assert_role() are staging's bodies; the profile guard trigger is
 * modelled on prevent_client_writes_to_protected_profile_columns (bypass via
 * app.bypass_profile_guard).
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-admin-legacy-id-queue-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (f) => fs.readFileSync(`${REPO}/supabase/migrations/${f}`, 'utf8');
const MIGRATION = read('20261208140000_admin_legacy_id_queue.sql');
const GUARD_SQL = read('20261013120000_system_notification_caller_guard.sql');
const SEND_FN = GUARD_SQL.slice(
  GUARD_SQL.indexOf('CREATE OR REPLACE FUNCTION public.send_system_notification('),
  GUARD_SQL.indexOf('REVOKE ALL ON FUNCTION public.send_system_notification')
);
if (!SEND_FN.includes('verification_rejected')) throw new Error('could not extract send_system_notification');

const ADMIN = '00000000-0000-0000-0000-0000000000a1';
const NOBODY = '00000000-0000-0000-0000-0000000000b1';
const P = (n) => `00000000-0000-0000-0000-00000000010${n}`;
const [EXT_NO_SELFIE, EXT_SELFIE, INTERNAL, STRIPE_PROCESSING, VERIFIED, EXT_B2] = [1, 2, 3, 4, 5, 6].map(P);

const SCHEMA = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(auth.jwt() ->> 'sub', '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT COALESCE(auth.jwt() ->> 'role', 'service_role') $$;
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
GRANT USAGE ON SCHEMA auth TO anon, authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated;
CREATE TABLE auth.users (id uuid PRIMARY KEY, raw_app_meta_data jsonb);

CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'public', 'pg_temp' AS $$
  SELECT COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
     AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid()
                  AND COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin');
$$;
CREATE FUNCTION public.admin_assert_role() RETURNS void LANGUAGE plpgsql STABLE
  SET search_path TO 'public', 'pg_temp' AS $$
BEGIN IF NOT public.is_admin() THEN RAISE EXCEPTION 'admin role required' USING ERRCODE = '42501'; END IF; END $$;
REVOKE ALL ON FUNCTION public.is_admin(), public.admin_assert_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin(), public.admin_assert_role() TO authenticated;

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, username text, is_internal boolean DEFAULT false,
  id_verification_status text DEFAULT 'unverified', stripe_identity_status text DEFAULT 'unverified',
  id_submitted_at timestamptz, selfie_submitted_at timestamptz, id_reviewed_at timestamptz,
  id_reviewer_id uuid, id_verification_rejection_reason text);

-- Models prevent_client_writes_to_protected_profile_columns for the id_* columns.
CREATE FUNCTION public.prevent_client_writes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF auth.role() = 'service_role' OR current_setting('app.bypass_profile_guard', true) = 'on' THEN RETURN NEW; END IF;
  IF NEW.id_verification_status IS DISTINCT FROM OLD.id_verification_status
     OR NEW.id_reviewed_at IS DISTINCT FROM OLD.id_reviewed_at
     OR NEW.id_reviewer_id IS DISTINCT FROM OLD.id_reviewer_id
     OR NEW.id_verification_rejection_reason IS DISTINCT FROM OLD.id_verification_rejection_reason THEN
    RAISE EXCEPTION 'Direct client writes to verification profile fields are not permitted' USING ERRCODE = '42501';
  END IF; RETURN NEW;
END $$;
CREATE TRIGGER trg_guard BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.prevent_client_writes();

CREATE TABLE public.admin_action_log (
  id bigserial PRIMARY KEY, admin_user_id uuid, action_type text, target_user_id uuid,
  reason text, result text, metadata jsonb, created_at timestamptz DEFAULT now());
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, type text, category text,
  title text, body text, data jsonb, read boolean DEFAULT false, created_at timestamptz DEFAULT now());
CREATE TABLE public.notifications_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipients jsonb, title text, body text,
  data jsonb, status text DEFAULT 'pending');
CREATE TABLE public.bounty_disputes (id int);  -- referenced lazily by the real function
CREATE TABLE public.bounties (id uuid);
CREATE TABLE public.bounty_cancellations (id uuid, requester_id uuid);

${SEND_FN}
REVOKE ALL ON FUNCTION public.send_system_notification(UUID, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_system_notification(UUID, TEXT, TEXT, TEXT, JSONB) TO authenticated, service_role;

INSERT INTO auth.users VALUES ('${ADMIN}', '{"role":"admin"}'), ('${NOBODY}', '{}');
INSERT INTO public.profiles (id, username, is_internal, id_verification_status, stripe_identity_status, id_submitted_at, selfie_submitted_at) VALUES
  ('${ADMIN}', 'admin', true, 'unverified', 'unverified', NULL, NULL),
  ('${NOBODY}', 'nobody', false, 'unverified', 'unverified', NULL, NULL),
  ('${EXT_NO_SELFIE}', 'ext_no_selfie', false, 'pending', 'unverified', now() - interval '170 days', NULL),
  ('${EXT_SELFIE}', 'ext_selfie', false, 'pending', 'unverified', now() - interval '120 days', now() - interval '120 days'),
  ('${EXT_B2}', 'ext_b2', false, 'pending', 'unverified', now() - interval '130 days', NULL),
  ('${INTERNAL}', 'internal', true, 'pending', 'unverified', now() - interval '100 days', NULL),
  ('${STRIPE_PROCESSING}', 'stripe_live', false, 'pending', 'processing', now() - interval '1 day', NULL),
  ('${VERIFIED}', 'verified', false, 'verified', 'verified', now() - interval '300 days', now() - interval '300 days');
`;

const claims = {
  admin: { sub: ADMIN, role: 'authenticated', app_metadata: { role: 'admin' } },
  nobody: { sub: NOBODY, role: 'authenticated', app_metadata: {} },
  anon: { role: 'anon' },
};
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

async function as(who, sql) {
  await db.exec(`SELECT set_config('request.jwt.claims', '${JSON.stringify(claims[who])}', false)`);
  await db.exec(`SET ROLE ${who === 'anon' ? 'anon' : 'authenticated'}`);
  try {
    return { rows: (await db.query(sql)).rows };
  } catch (e) {
    return { code: e.code ?? 'ERR', message: e.message };
  } finally {
    await db.exec('RESET ROLE');
  }
}
const q = async (sql) => (await db.query(sql)).rows;
const summary = async () => (await as('admin', 'SELECT public.admin_legacy_id_queue_summary() s')).rows[0].s;
const reject = (who, id, notes = 'null') => as(who, `SELECT public.admin_reject_legacy_id_submission('${id}', ${notes}) r`);

console.log('\n== queue summary ==');
let s = await summary();
check('external pending counts only external legacy rows (Stripe-processing and verified excluded)', s.pending_external, 3);
check('internal accounts are counted separately, not folded in', s.pending_internal, 1);
check('missing-selfie count (external only)', s.missing_selfie_external, 2);
check('oldest external submission is reported', typeof s.oldest_submitted_at_external, 'string');
check('NEGATIVE non-admin cannot read the summary (42501)', (await as('nobody', 'SELECT public.admin_legacy_id_queue_summary()')).code, '42501');
check('NEGATIVE anon cannot execute the summary (42501)', (await as('anon', 'SELECT public.admin_legacy_id_queue_summary()')).code, '42501');

console.log('\n== reject a legacy submission ==');
const r1 = await reject('admin', EXT_NO_SELFIE, `'stale 170 days'`);
check('admin rejects a legacy submission', [r1.rows?.[0]?.r?.idempotent, r1.rows?.[0]?.r?.status, r1.rows?.[0]?.r?.user_id], [false, 'rejected', EXT_NO_SELFIE]);
const row = (await q(`SELECT * FROM public.profiles WHERE id = '${EXT_NO_SELFIE}'`))[0];
check('  status is rejected', row.id_verification_status, 'rejected');
check('  id_reviewed_at is set', row.id_reviewed_at !== null, true);
check('  reviewer is the admin', row.id_reviewer_id, ADMIN);
check('  a rejection reason the app can show is set', /Verify again in the app/.test(row.id_verification_rejection_reason), true);
const n = await q(`SELECT type, category, title, body FROM public.notifications WHERE user_id = '${EXT_NO_SELFIE}'`);
check('  exactly one notification row, type verification_rejected', n.map((x) => [x.type, x.category]), [['verification_rejected', 'verification']]);
check('  the notice points to the in-app ID check', /Resubmit ID verification/.test(n[0]?.body ?? ''), true);
const ob = await q(`SELECT data->>'type' t FROM public.notifications_outbox WHERE recipients = jsonb_build_array('${EXT_NO_SELFIE}'::text)`);
check('  and one outbox row for push', ob.map((x) => x.t), ['verification_rejected']);
const lg = await q(`SELECT action_type, result, metadata->>'legacy' legacy FROM public.admin_action_log WHERE target_user_id = '${EXT_NO_SELFIE}'`);
check('  and an audit row marked legacy', lg, [{ action_type: 'id_verification_review', result: 'success', legacy: 'true' }]);
check('  the dashboard count drops by one', (await summary()).pending_external, 2);

console.log('\n== idempotency ==');
const r2 = await reject('admin', EXT_NO_SELFIE);
check('rejecting the same person again is a no-op', r2.rows?.[0]?.r?.idempotent, true);
check('  no second notification', (await q(`SELECT count(*)::int n FROM public.notifications WHERE user_id = '${EXT_NO_SELFIE}'`))[0].n, 1);
check('  no second audit row', (await q(`SELECT count(*)::int n FROM public.admin_action_log WHERE target_user_id = '${EXT_NO_SELFIE}'`))[0].n, 1);

console.log('\n== refusals (negative controls) ==');
check('a non-admin cannot reject (42501)', (await reject('nobody', EXT_SELFIE)).code, '42501');
check('  and nothing changed', (await q(`SELECT id_verification_status s FROM public.profiles WHERE id = '${EXT_SELFIE}'`))[0].s, 'pending');
check('anon cannot execute it (42501)', (await reject('anon', EXT_SELFIE)).code, '42501');
check('a verified user cannot be rejected through the legacy path (55000)', (await reject('admin', VERIFIED)).code, '55000');
check('a live Stripe Identity session cannot be rejected (55000)', (await reject('admin', STRIPE_PROCESSING)).code, '55000');
check('an admin cannot review their own row (42501)', (await reject('admin', ADMIN)).code, '42501');
check('an unknown user is P0002', (await reject('admin', '00000000-0000-0000-0000-00000000ffff')).code, 'P0002');
check('the profile guard still blocks a direct client write to id_reviewed_at',
  (await as('nobody', `UPDATE public.profiles SET id_reviewed_at = now() WHERE id = '${NOBODY}'`)).code, '42501');
check('  and the bypass did not leak out of the RPC', (await q(`SELECT current_setting('app.bypass_profile_guard', true) IS DISTINCT FROM 'on' ok`))[0].ok, true);

console.log('\n== atomic: the notice failing rolls the rejection back ==');
await db.exec('ALTER TABLE public.notifications RENAME TO notifications_broken');
const rBad = await reject('admin', EXT_SELFIE);
await db.exec('ALTER TABLE public.notifications_broken RENAME TO notifications');
check('rejection errors when the notice cannot be written', !!rBad.code, true);
const after = (await q(`SELECT id_verification_status s, id_reviewed_at r FROM public.profiles WHERE id = '${EXT_SELFIE}'`))[0];
check('  the submission is still pending, not half-rejected', [after.s, after.r], ['pending', null]);
check('  and no audit row was left behind', (await q(`SELECT count(*)::int n FROM public.admin_action_log WHERE target_user_id = '${EXT_SELFIE}'`))[0].n, 0);

console.log('\n== privileges ==');
for (const fn of ['admin_legacy_id_queue_summary()', 'admin_reject_legacy_id_submission(uuid,text)']) {
  const r = await q(`SELECT has_function_privilege('anon', 'public.${fn}', 'EXECUTE') a`);
  check(`anon has no EXECUTE on ${fn}`, r[0].a, false);
}
const meta = await q(`SELECT proname, prosecdef, proconfig::text cfg FROM pg_proc
  WHERE proname IN ('admin_legacy_id_queue_summary','admin_reject_legacy_id_submission')`);
check('both are SECURITY DEFINER with a pinned search_path', meta.every((m) => m.prosecdef && /search_path/.test(m.cfg)), true);

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
