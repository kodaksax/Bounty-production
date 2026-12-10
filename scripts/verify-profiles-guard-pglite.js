/* scripts/verify-profiles-guard-pglite.js
 *
 * Functional checks for SEC-01 / SEC-02 (Admin Operations Audit 2026-12-01):
 *   supabase/migrations/20261207210000_profiles_guard_insert_and_account_status.sql
 *   supabase/migrations/20261207210100_revoke_user_sessions.sql
 * on an in-process PostgreSQL (PGlite). This does not replace the staging run
 * (scripts/verify-profiles-guard-staging.mjs); it proves the SQL itself.
 *
 * The schema is a stand-in for Supabase: anon / authenticated / service_role
 * roles, auth.uid() / auth.role() read from request.jwt.claims, every client
 * role granted ALL on profiles (as live), the 11 profiles policies live on
 * staging and prod on 2026-12-07, is_account_active(), and the guard as it was
 * before this change (taken from the rollback file, which restores it).
 *
 * It runs twice: once with staging's column defaults and once with prod's
 * (they differ: role 'user' NOT NULL vs NULL; verified NULL vs false), because
 * the INSERT guard reads defaults from the catalog.
 *
 * Each run first shows the holes exist (negative control), applies the
 * forward migrations verbatim, checks the acceptance cases, then applies the
 * rollback and checks the old state is back.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-profiles-guard-pglite.js
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const MIG_GUARD = path.join(ROOT, 'supabase/migrations/20261207210000_profiles_guard_insert_and_account_status.sql');
const MIG_SESSIONS = path.join(ROOT, 'supabase/migrations/20261207210100_revoke_user_sessions.sql');
const DOWN_GUARD = path.join(ROOT, 'supabase/rollbacks/staging/20261207210000_profiles_guard_insert_and_account_status.down.sql');

function loadPGlite() {
  const from = process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : __filename;
  const req = createRequire(from);
  return import(pathToFileURL(req.resolve('@electric-sql/pglite')).href).then((m) => m.PGlite);
}

const read = (p) => fs.readFileSync(p, 'utf8');

/** The pre-change guard function + UPDATE-only trigger, from the rollback file. */
function preChangeGuard() {
  const down = read(DOWN_GUARD);
  const start = down.indexOf('CREATE OR REPLACE FUNCTION');
  const endMarker = 'FOR EACH ROW EXECUTE FUNCTION public.prevent_client_writes_to_protected_profile_columns();';
  const end = down.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error('could not extract the pre-change guard from the rollback file');
  return down.slice(start, end + endMarker.length);
}

// Guarded columns, with staging's and prod's defaults (information_schema, 2026-12-07).
function profilesDDL(env) {
  const prod = env === 'production';
  return `
CREATE TABLE public.profiles (
  id uuid PRIMARY KEY,
  username text,
  updated_at timestamptz,
  is_internal boolean NOT NULL DEFAULT false,
  balance numeric NOT NULL DEFAULT 0.00,
  withdrawable_balance numeric NOT NULL DEFAULT 0,
  balance_on_hold numeric NOT NULL DEFAULT 0,
  balance_frozen boolean NOT NULL DEFAULT false,
  withdrawal_count integer,
  last_withdrawal_at timestamp,
  cancellation_count integer,
  payout_failed_at timestamptz,
  payout_failure_code text,
  stripe_connect_account_id text,
  stripe_customer_id text,
  stripe_connect_onboarded_at timestamptz,
  stripe_connect_charges_enabled boolean DEFAULT false,
  stripe_connect_payouts_enabled boolean DEFAULT false,
  stripe_connect_requirements jsonb,
  stripe_connect_onboarding_complete boolean DEFAULT false,
  charges_enabled boolean,
  payouts_enabled boolean,
  details_submitted boolean,
  disabled_reason text,
  risk_level text NOT NULL DEFAULT 'low',
  risk_score integer NOT NULL DEFAULT 0,
  account_restricted boolean NOT NULL DEFAULT false,
  restriction_reason text,
  restricted_at timestamptz,
  account_status text NOT NULL DEFAULT 'active' CHECK (account_status IN ('active','suspended','banned')),
  verification_status text NOT NULL DEFAULT 'pending',
  kyc_verified_at timestamptz,
  id_verification_status text DEFAULT 'unverified',
  id_submitted_at timestamptz,
  id_reviewed_at timestamptz,
  id_reviewer_id uuid,
  age_verified boolean,
  age_verified_at timestamptz,
  phone_verified boolean,
  phone_verified_at timestamptz,
  selfie_submitted_at timestamptz,
  verified boolean ${prod ? 'DEFAULT false' : ''},
  role text ${prod ? '' : "NOT NULL DEFAULT 'user'"},
  stripe_identity_session_id text,
  stripe_identity_status text DEFAULT 'unstarted',
  id_verification_rejection_reason text,
  verified_since timestamptz,
  stripe_identity_last_event_at timestamptz
);`;
}

function schema(env) {
  return `
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
-- Supabase grants EXECUTE on new functions to the client roles directly.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT (auth.jwt() ->> 'sub')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt() ->> 'role' $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE auth.sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL);
CREATE TABLE auth.refresh_tokens (
  id bigserial PRIMARY KEY, user_id varchar(255),
  session_id uuid REFERENCES auth.sessions(id) ON DELETE CASCADE);

${profilesDDL(env)}
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.profiles TO anon, authenticated, service_role;

CREATE FUNCTION public.is_account_active(p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT COALESCE((SELECT account_status = 'active' FROM public.profiles WHERE id = p_user_id), true);
$$;

-- The 11 live policies (staging and prod, 2026-12-07).
CREATE POLICY "Users can insert own profile" ON public.profiles FOR INSERT TO public WITH CHECK (auth.uid() = id);
CREATE POLICY "Users insert their profile" ON public.profiles FOR INSERT TO public WITH CHECK (auth.uid() = id);
CREATE POLICY allow_profiles_insert_self ON public.profiles FOR INSERT TO public WITH CHECK (auth.uid() = id);
CREATE POLICY profiles_insert_own ON public.profiles FOR INSERT TO authenticated WITH CHECK (auth.uid() = id);
CREATE POLICY "Users can view own profile" ON public.profiles FOR SELECT TO public USING (auth.uid() = id);
CREATE POLICY allow_profiles_select_self ON public.profiles FOR SELECT TO public USING (auth.uid() = id);
CREATE POLICY profiles_select_own ON public.profiles FOR SELECT TO public USING (auth.uid() = id);
CREATE POLICY "Users can update own profile" ON public.profiles FOR UPDATE TO public USING (auth.uid() = id) WITH CHECK (auth.uid() = id);
CREATE POLICY allow_profiles_update_self ON public.profiles FOR UPDATE TO public USING (auth.uid() = id) WITH CHECK (auth.uid() = id);
CREATE POLICY profiles_update_own ON public.profiles FOR UPDATE TO authenticated
  USING (auth.uid() = id) WITH CHECK ((auth.uid() = id) AND public.is_account_active(auth.uid()));
CREATE POLICY allow_profiles_delete_self ON public.profiles FOR DELETE TO public USING (auth.uid() = id);

${preChangeGuard()}
`;
}

const ATTACKER = '00000000-0000-0000-0000-0000000000a1';
const SUSPENDED = '00000000-0000-0000-0000-0000000000b2';
const NEWUSER = '00000000-0000-0000-0000-0000000000c3';
const OTHER = '00000000-0000-0000-0000-0000000000d4';

let failures = 0;
function check(name, ok, info) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info !== undefined ? '  -- ' + JSON.stringify(info) : ''}`);
}

/** Run sql as a client role with a JWT for `sub`; returns { rows, error }. */
async function as(db, role, sub, sql, params) {
  const claims = JSON.stringify(sub ? { sub, role } : { role });
  try {
    await db.exec(`SET ROLE ${role}`);
    await db.query(`SELECT set_config('request.jwt.claims', $1, false)`, [claims]);
    const r = await db.query(sql, params);
    return { rows: r.rows, affected: r.affectedRows };
  } catch (e) {
    return { error: { code: e.code, message: e.message } };
  } finally {
    await db.exec(`RESET ROLE`);
    await db.query(`SELECT set_config('request.jwt.claims', '', false)`);
  }
}

const EXPLOIT_INSERT = `INSERT INTO public.profiles
  (id, username, balance, balance_frozen, verified, role, account_status, id_verification_status,
   stripe_connect_account_id, stripe_connect_payouts_enabled, risk_level)
  VALUES ($1, 'x', 50, false, true, 'admin', 'active', 'approved', 'acct_x', true, 'low')`;

async function row(db, id) {
  const r = await db.query(
    `SELECT balance::text, balance_frozen, verified, role, account_status, id_verification_status,
            stripe_connect_account_id, stripe_connect_payouts_enabled, withdrawable_balance::text
       FROM public.profiles WHERE id = $1`,
    [id]
  );
  return r.rows[0];
}

async function seed(db) {
  await db.exec(`DELETE FROM public.profiles; DELETE FROM auth.sessions;`);
  // Backend inserts (no JWT), as handle_new_user() does.
  await db.query(`INSERT INTO public.profiles (id, username, balance) VALUES ($1, 'attacker', 0)`, [ATTACKER]);
  await db.query(`INSERT INTO public.profiles (id, username, account_status) VALUES ($1, 'susp', 'suspended')`, [SUSPENDED]);
  await db.query(`INSERT INTO public.profiles (id, username, balance) VALUES ($1, 'other', 12)`, [OTHER]);
}

async function runEnv(PGlite, env) {
  console.log(`\n=== ${env} column defaults ===`);
  const db = await PGlite.create();
  await db.exec(schema(env));
  await seed(db);

  // ── Negative control: the holes exist before the migration ──
  let r = await as(db, 'authenticated', ATTACKER, `DELETE FROM public.profiles WHERE id = $1`, [ATTACKER]);
  check('[before] user can delete own profile (SEC-01 hole present)', !r.error && r.affected === 1, r.error);
  r = await as(db, 'authenticated', ATTACKER, EXPLOIT_INSERT, [ATTACKER]);
  const before = await row(db, ATTACKER);
  check('[before] re-insert keeps balance 50 / role admin (SEC-01 hole present)',
    !r.error && before && Number(before.balance) === 50 && before.role === 'admin', before);
  r = await as(db, 'authenticated', SUSPENDED, `UPDATE public.profiles SET account_status = 'active' WHERE id = $1`, [SUSPENDED]);
  check('[before] suspended user can self-reinstate (SEC-02 hole present)',
    !r.error && (await row(db, SUSPENDED)).account_status === 'active', r.error);

  // ── Apply the forward migrations verbatim ──
  await seed(db);
  await db.exec(read(MIG_GUARD));
  await db.exec(read(MIG_SESSIONS));

  const trg = await db.query(
    `SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgname = 'trg_prevent_client_writes_to_protected_profile_columns'`
  );
  check('trigger fires BEFORE INSERT OR UPDATE', /BEFORE INSERT OR UPDATE ON public\.profiles/.test(trg.rows[0].d), trg.rows[0].d);
  const pols = (await db.query(`SELECT policyname, cmd FROM pg_policies WHERE tablename = 'profiles' ORDER BY 1`)).rows;
  check('no DELETE policy remains', !pols.some((p) => p.cmd === 'DELETE'), pols);
  check('profiles_update_own is the only UPDATE policy',
    JSON.stringify(pols.filter((p) => p.cmd === 'UPDATE').map((p) => p.policyname)) === '["profiles_update_own"]');

  // SEC-01 (a): delete refused
  r = await as(db, 'authenticated', ATTACKER, `DELETE FROM public.profiles WHERE id = $1`, [ATTACKER]);
  check('SEC-01a authenticated DELETE own profile -> 42501', r.error?.code === '42501', r.error ?? r);
  check('SEC-01a profile still there', !!(await row(db, ATTACKER)));
  r = await as(db, 'anon', null, `DELETE FROM public.profiles WHERE id = $1`, [ATTACKER]);
  check('SEC-01a anon DELETE -> 42501', r.error?.code === '42501', r.error ?? r);

  // SEC-01 (b): client insert with protected values stored with defaults
  r = await as(db, 'authenticated', NEWUSER, EXPLOIT_INSERT, [NEWUSER]);
  const ins = await row(db, NEWUSER);
  const wantRole = env === 'production' ? null : 'user';
  const wantVerified = env === 'production' ? false : null;
  check('SEC-01b client INSERT accepted but protected columns reset to defaults',
    !r.error && ins && Number(ins.balance) === 0 && ins.balance_frozen === false &&
      ins.verified === wantVerified && ins.role === wantRole && ins.account_status === 'active' &&
      ins.id_verification_status === 'unverified' && ins.stripe_connect_account_id === null &&
      ins.stripe_connect_payouts_enabled === false && Number(ins.withdrawable_balance) === 0,
    r.error ?? ins);
  r = await as(db, 'authenticated', NEWUSER,
    `INSERT INTO public.profiles (id, username, account_status) VALUES ($1, 'y', 'banned')`, [OTHER]);
  check('SEC-01b inserting a row for someone else is still refused by RLS', r.error?.code === '42501', r.error ?? r);

  // SEC-01 (c): the signup upsert path (PostgREST upsert = INSERT .. ON CONFLICT DO UPDATE)
  r = await as(db, 'authenticated', ATTACKER,
    `INSERT INTO public.profiles (id, username) VALUES ($1, 'renamed')
       ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username`, [ATTACKER]);
  const ups = await db.query(`SELECT username FROM public.profiles WHERE id = $1`, [ATTACKER]);
  check('SEC-01c signup upsert of an existing row still works', !r.error && ups.rows[0].username === 'renamed', r.error);
  await db.query(`DELETE FROM public.profiles WHERE id = $1`, [NEWUSER]);
  r = await as(db, 'authenticated', NEWUSER,
    `INSERT INTO public.profiles (id, username) VALUES ($1, 'fresh')
       ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username`, [NEWUSER]);
  check('SEC-01c signup upsert of a missing row still works', !r.error && !!(await row(db, NEWUSER)), r.error);
  r = await as(db, 'authenticated', OTHER,
    `INSERT INTO public.profiles (id, username, balance) VALUES ($1, 'other', 999)
       ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, balance = EXCLUDED.balance`, [OTHER]);
  check('SEC-01c upsert that tries to change balance -> 42501, balance unchanged',
    r.error?.code === '42501' && Number((await row(db, OTHER)).balance) === 12, r.error ?? r);

  // SEC-01 (d): service role and backend inserts keep their values
  r = await as(db, 'service_role', null,
    `INSERT INTO public.profiles (id, username, balance, role) VALUES ('00000000-0000-0000-0000-0000000000e5', 's', 50, 'admin')`);
  const svc = await row(db, '00000000-0000-0000-0000-0000000000e5');
  check('SEC-01d service_role INSERT keeps balance 50', !r.error && Number(svc.balance) === 50 && svc.role === 'admin', r.error ?? svc);
  await db.query(`INSERT INTO public.profiles (id, username, balance) VALUES ('00000000-0000-0000-0000-0000000000f6', 'h', 7)`);
  check('SEC-01d backend (no JWT) INSERT keeps its values', Number((await row(db, '00000000-0000-0000-0000-0000000000f6')).balance) === 7);
  r = await as(db, 'service_role', null, `DELETE FROM public.profiles WHERE id = '00000000-0000-0000-0000-0000000000e5'`);
  check('SEC-01e service_role DELETE (auth fn fallback / FK cascade path) still works', !r.error && r.affected === 1, r.error);

  // SEC-02
  r = await as(db, 'authenticated', SUSPENDED, `UPDATE public.profiles SET account_status = 'active' WHERE id = $1`, [SUSPENDED]);
  check('SEC-02a suspended user sets account_status=active -> 42501',
    r.error?.code === '42501' && (await row(db, SUSPENDED)).account_status === 'suspended', r.error ?? r);
  r = await as(db, 'authenticated', ATTACKER, `UPDATE public.profiles SET account_status = 'banned' WHERE id = $1`, [ATTACKER]);
  check('SEC-02a active user cannot change own account_status either -> 42501', r.error?.code === '42501', r.error ?? r);
  r = await as(db, 'authenticated', ATTACKER, `UPDATE public.profiles SET username = 'ok' WHERE id = $1`, [ATTACKER]);
  check('SEC-02 active user can still edit an ordinary column', !r.error && r.affected === 1, r.error);
  r = await as(db, 'authenticated', SUSPENDED, `UPDATE public.profiles SET username = 'nope' WHERE id = $1`, [SUSPENDED]);
  check('SEC-02 suspended user edits are refused by profiles_update_own (42501)', r.error?.code === '42501', r.error ?? r);
  r = await as(db, 'anon', null, `UPDATE public.profiles SET account_status = 'active' WHERE id = $1`, [SUSPENDED]);
  check('SEC-02d anon UPDATE changes nothing', !!r.error || r.affected === 0, r.error ?? r);
  r = await as(db, 'service_role', null, `UPDATE public.profiles SET account_status = 'active' WHERE id = $1`, [SUSPENDED]);
  check('SEC-02b service_role (admin-profiles) restore still works',
    !r.error && (await row(db, SUSPENDED)).account_status === 'active', r.error);

  // fn_revoke_user_sessions
  await db.query(`INSERT INTO auth.sessions (user_id) VALUES ($1), ($1), ($2)`, [SUSPENDED, OTHER]);
  await db.exec(`INSERT INTO auth.refresh_tokens (user_id, session_id) SELECT user_id::text, id FROM auth.sessions;
                 INSERT INTO auth.refresh_tokens (user_id) VALUES ('${SUSPENDED}');`);
  r = await as(db, 'authenticated', ATTACKER, `SELECT public.fn_revoke_user_sessions($1) AS n`, [SUSPENDED]);
  check('fn_revoke_user_sessions: authenticated -> 42501', r.error?.code === '42501', r.error ?? r);
  r = await as(db, 'anon', null, `SELECT public.fn_revoke_user_sessions($1) AS n`, [SUSPENDED]);
  check('fn_revoke_user_sessions: anon -> 42501', r.error?.code === '42501', r.error ?? r);
  r = await as(db, 'service_role', null, `SELECT public.fn_revoke_user_sessions($1) AS n`, [SUSPENDED]);
  const left = (await db.query(
    `SELECT (SELECT count(*) FROM auth.sessions WHERE user_id = $1)::int s,
            (SELECT count(*) FROM auth.refresh_tokens WHERE user_id = $1::text)::int t,
            (SELECT count(*) FROM auth.sessions WHERE user_id = $2)::int other`, [SUSPENDED, OTHER])).rows[0];
  check('fn_revoke_user_sessions: service_role ends 2 sessions + all refresh tokens, other user untouched',
    !r.error && r.rows[0].n === 2 && left.s === 0 && left.t === 0 && left.other === 1, r.error ?? { n: r.rows[0].n, left });

  // ── Rollback restores the old state ──
  await db.exec(read(DOWN_GUARD));
  const pols2 = (await db.query(`SELECT policyname FROM pg_policies WHERE tablename = 'profiles'`)).rows.map((p) => p.policyname);
  const trg2 = (await db.query(
    `SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgname = 'trg_prevent_client_writes_to_protected_profile_columns'`)).rows[0].d;
  check('rollback restores the 3 dropped policies and the UPDATE-only trigger',
    ['allow_profiles_delete_self', 'allow_profiles_update_self', 'Users can update own profile'].every((p) => pols2.includes(p)) &&
      /BEFORE UPDATE ON/.test(trg2) && pols2.length === 11, { pols2, trg2 });

  await db.close();
}

(async () => {
  const PGlite = await loadPGlite();
  await runEnv(PGlite, 'staging');
  await runEnv(PGlite, 'production');
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
