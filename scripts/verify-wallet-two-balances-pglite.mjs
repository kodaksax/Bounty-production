/* scripts/verify-wallet-two-balances-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261203120000_wallet_two_balances.sql
 *   supabase/migrations/20261203120100_wallet_withdrawable_backfill.sql
 * and their production rollbacks.
 *
 * The schema is a minimal stand-in with production's columns, enums,
 * unique indexes and CHECKs. The "before" functions are loaded from the
 * production rollback file, which is generated from production's live
 * bodies, so the before-checks run the code production runs today.
 *
 * Order:
 *   1. before: history written with production's functions, and the defect
 *      (a top-up is cashed out) reproduced;
 *   2. migration applied twice (idempotent), backfill dry run, apply, revert,
 *      re-apply; reconciliation drift 0;
 *   3. every transaction type, the escrow split and its exact reversal,
 *      withdrawal limits, the 72 h rule, the linked-pair hold, velocity,
 *      refund-to-card limits, the client-write guard, grants;
 *   4. rollbacks: old behaviour back, new columns gone.
 *
 * No Stripe call is made anywhere: this is SQL only.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-wallet-two-balances-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.on('unhandledRejection', (e) => {
  console.error('UNCAUGHT:', e?.message, e?.code ?? '', e?.where ?? '');
  process.exit(2);
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');

const MIGRATION = read('supabase/migrations/20261203120000_wallet_two_balances.sql');
const BACKFILL = read('supabase/migrations/20261203120100_wallet_withdrawable_backfill.sql');
const ROLLBACK = read('supabase/rollbacks/production/20261203120000_wallet_two_balances.down.sql');
const VERIFY_SQL = read('supabase/ops/wallet_two_balances_verify.sql');
const BACKFILL_ROLLBACK = read('supabase/rollbacks/production/20261203120100_wallet_withdrawable_backfill.down.sql');
const VELOCITY = read('supabase/migrations/20261206120000_wallet_velocity_five_topups.sql');
const VELOCITY_ROLLBACK = read('supabase/rollbacks/production/20261206120000_wallet_velocity_five_topups.down.sql');

const db = await PGlite.create();
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

// ─── Supabase-ish base ──────────────────────────────────────────────────────
await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE supabase_admin NOLOGIN;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE auth.sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, ip inet, created_at timestamptz DEFAULT now());
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(auth.jwt()->>'sub', '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt()->>'role' $$;

CREATE TYPE public.wallet_tx_type_enum AS ENUM ('escrow','release','refund','deposit','withdrawal','dispute_loss','admin_adjustment');
CREATE TYPE public.wallet_tx_status_enum AS ENUM ('pending','completed','failed','manually_paid');

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, username text,
  balance numeric(10,2) NOT NULL DEFAULT 0 CONSTRAINT check_balance_non_negative CHECK (balance >= 0),
  balance_on_hold numeric(12,2) DEFAULT 0 CONSTRAINT check_balance_on_hold_non_negative CHECK (balance_on_hold >= 0),
  balance_frozen boolean DEFAULT false,
  account_status text DEFAULT 'active' CONSTRAINT profiles_account_status_check CHECK (account_status IN ('active','suspended','banned')),
  is_internal boolean DEFAULT false, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
  withdrawal_count int, last_withdrawal_at timestamptz, cancellation_count int, payout_failed_at timestamptz,
  payout_failure_code text, stripe_connect_account_id text, stripe_customer_id text, stripe_connect_onboarded_at timestamptz,
  stripe_connect_charges_enabled boolean, stripe_connect_payouts_enabled boolean, stripe_connect_requirements jsonb,
  stripe_connect_onboarding_complete boolean, charges_enabled boolean, payouts_enabled boolean, details_submitted boolean,
  disabled_reason text, risk_level text, risk_score int, account_restricted boolean, restriction_reason text,
  restricted_at timestamptz, verification_status text, kyc_verified_at timestamptz, id_verification_status text,
  id_submitted_at timestamptz, id_reviewed_at timestamptz, id_reviewer_id uuid, age_verified boolean,
  age_verified_at timestamptz, phone_verified boolean, phone_verified_at timestamptz, selfie_submitted_at timestamptz,
  verified boolean, role text, stripe_identity_session_id text, stripe_identity_status text,
  id_verification_rejection_reason text, verified_since timestamptz, stripe_identity_last_event_at timestamptz
);
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_select ON public.profiles FOR SELECT USING (true);
CREATE POLICY own_update ON public.profiles FOR UPDATE USING (auth.uid() = id);
CREATE POLICY own_insert ON public.profiles FOR INSERT WITH CHECK (auth.uid() = id);

CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, poster_id uuid, user_id uuid, amount numeric DEFAULT 0, is_for_honor boolean DEFAULT false,
  status text DEFAULT 'open', funding_mode text DEFAULT 'at_post', payment_architecture_version smallint DEFAULT 1,
  title text, accepted_by uuid, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());

CREATE TABLE public.wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type public.wallet_tx_type_enum, amount numeric, bounty_id uuid,
  description text, status public.wallet_tx_status_enum, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
  metadata jsonb, completed_at timestamp, stripe_payment_intent_id text, stripe_charge_id text, stripe_transfer_id text,
  stripe_connect_account_id text, stripe_refund_id text, user_id uuid, idempotency_key text, payout_method text,
  stripe_payout_id text, instant_fee_amount numeric, stripe_payout_status text);
CREATE UNIQUE INDEX idx_wallet_tx_stripe_payment_intent_unique ON public.wallet_transactions (stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL;
CREATE UNIQUE INDEX idx_wallet_tx_stripe_refund_id_unique ON public.wallet_transactions (stripe_refund_id) WHERE stripe_refund_id IS NOT NULL;
CREATE UNIQUE INDEX idx_wallet_tx_one_escrow_per_bounty ON public.wallet_transactions (bounty_id) WHERE type = 'escrow' AND status = 'completed';
CREATE UNIQUE INDEX idx_wallet_tx_one_pending_withdrawal ON public.wallet_transactions (user_id) WHERE type = 'withdrawal' AND status = 'pending';
CREATE UNIQUE INDEX idx_wallet_tx_admin_adjustment_idempotency ON public.wallet_transactions (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL AND type = 'admin_adjustment';

CREATE TABLE public.bounty_disputes (id serial PRIMARY KEY, bounty_id uuid, status text, winner text, hold_amount numeric DEFAULT 0, reason text);
CREATE TABLE public.bounty_cancellations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, status text,
  responder_id uuid, response_message text, refund_amount numeric, resolved_at timestamptz);
CREATE TABLE public.trust_review_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL, reason_code text, bounty_id uuid, submission_id uuid,
  dispute_id integer, poster_id uuid, hunter_id uuid, status text NOT NULL DEFAULT 'open', opened_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz, facts jsonb NOT NULL DEFAULT '{}', auto_release_eligible boolean, auto_release_blockers text[],
  resolution text, resolution_source text, resolved_at timestamptz, resolved_by uuid, notes text, updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trust_review_queue_kind_check CHECK (kind = ANY (ARRAY['completion_review_overdue','dispute'])),
  CONSTRAINT trust_review_queue_status_check CHECK (status = ANY (ARRAY['open','contacted','resolved'])),
  CONSTRAINT trust_review_queue_check CHECK ((status = 'resolved') = ((resolved_at IS NOT NULL) AND (resolution IS NOT NULL))),
  CONSTRAINT trust_review_queue_resolution_check CHECK (resolution IS NULL OR resolution = ANY (ARRAY['poster_approved','poster_requested_revision','poster_rejected','disputed','bounty_closed','dispute_resolved_poster','dispute_resolved_hunter','dispute_closed','released_by_support','refunded_by_support','hunter_cancelled','no_action_needed','other'])));
CREATE TABLE public.support_cases (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text DEFAULT 'open', kind text, channel text,
  poster_id uuid, bounty_id uuid, summary text, metadata jsonb DEFAULT '{}', dedupe_key text UNIQUE,
  CONSTRAINT support_cases_kind_check CHECK (kind = ANY (ARRAY['email_reply','email_reply_unmatched','web_contact','problem_report','completion_without_submission','release_blocked','geocode_failed'])));
CREATE TABLE public.admin_action_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), admin_user_id uuid, action_type text, target_user_id uuid,
  target_transaction_id uuid, amount numeric, reason text, result text, metadata jsonb, created_at timestamptz DEFAULT now(),
  CONSTRAINT admin_action_log_action_type_check CHECK (action_type = ANY (ARRAY['force_retry_withdrawal','manual_balance_adjustment','mark_externally_settled_withdrawal','reverse_stripe_transfer','run_stripe_balance_sync','acknowledge_reconciliation_finding','account_status_change','role_change','id_verification_review'])),
  CONSTRAINT admin_action_log_result_check CHECK (result = ANY (ARRAY['success','failure'])));
CREATE TABLE public.push_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, profile_id uuid, device_id text, token text);

CREATE FUNCTION public.admin_assert_role() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_user IN ('postgres','service_role') AND auth.jwt()->'app_metadata'->>'role' IS NULL AND auth.role() IS DISTINCT FROM 'authenticated' THEN RETURN; END IF;
  IF COALESCE(auth.jwt()->'app_metadata'->>'role','') <> 'admin' THEN RAISE EXCEPTION 'admin role required' USING ERRCODE = '42501'; END IF;
END $$;
`);

// Production's live bodies (and grants) as the "before" state.
await db.exec(ROLLBACK);
await db.exec(`
CREATE TRIGGER trg_prevent_client_writes_to_protected_profile_columns BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.prevent_client_writes_to_protected_profile_columns();
CREATE TRIGGER trg_bounties_reserve_escrow AFTER INSERT ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.fn_reserve_bounty_escrow();
`);

// ─── helpers ────────────────────────────────────────────────────────────────
const uid = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const bid = (n) => `10000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

async function as(role, sub, sql, params) {
  return db.transaction(async (tx) => {
    const claims = role === 'service_role' ? { role } : { role, sub, ...(sub === ADMIN ? { app_metadata: { role: 'admin' } } : {}) };
    await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    await tx.exec(`SET LOCAL ROLE ${role}`);
    return (await tx.query(sql, params)).rows;
  });
}
const svc = (sql, params) => as('service_role', null, sql, params);
const svc1 = async (sql, params) => (await svc(sql, params))[0];
async function err(fn) {
  try { await fn(); return null; } catch (e) { return e; }
}
// Superuser setup writes and reads. Setup is a trusted write, so it carries
// the same bypass flag the SECURITY DEFINER wallet functions set.
const sup = (sql, params) => db.transaction(async (tx) => {
  await tx.query(`SELECT set_config('app.bypass_profile_guard', 'on', true)`);
  return (await tx.query(sql, params)).rows;
});
const prof = async (id) => (await sup(`SELECT balance::numeric b, COALESCE((to_jsonb(p)->>'withdrawable_balance')::numeric, NULL) w, account_status FROM public.profiles p WHERE id=$1`, [id]))[0];
const num = (x) => (x == null ? null : Number(x));
const bw = async (id) => { const p = await prof(id); return [num(p.b), num(p.w)]; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function user(n, { name = `u${n}`, ageHours = 24 * 30, ip = null, status = 'active' } = {}) {
  const id = uid(n);
  await sup(`INSERT INTO auth.users (id, created_at) VALUES ($1, now() - make_interval(hours => $2))`, [id, ageHours]);
  await sup(`INSERT INTO public.profiles (id, username, account_status, created_at) VALUES ($1, $2, $3, now() - make_interval(hours => $4))`, [id, name, status, ageHours]);
  if (ip) await sup(`INSERT INTO auth.sessions (user_id, ip, created_at) VALUES ($1, $2, now() - make_interval(hours => $3))`, [id, ip, ageHours]);
  return id;
}
let piSeq = 0;
const deposit = (u, amt, fp = null, daysAgo = 0) =>
  svc1(`SELECT * FROM public.apply_deposit($1, $2, $3, $4)`, [u, amt, `pi_test_${++piSeq}`, fp ? { card_fingerprint: fp, purpose: 'wallet_deposit' } : { purpose: 'wallet_deposit' }])
    .then(async (r) => { if (daysAgo) await sup(`UPDATE public.wallet_transactions SET created_at = now() - make_interval(days => $2) WHERE id = $1`, [r.tx_id, daysAgo]); return r; });
async function bounty(n, poster, amount, { mode = 'at_accept', hunter = null, createdHoursAgo = 1 } = {}) {
  const id = bid(n);
  await sup(`INSERT INTO public.bounties (id, poster_id, user_id, amount, funding_mode, accepted_by, title, created_at)
             VALUES ($1,$2,$2,$3,$4,$5,'b',now() - make_interval(hours => $6))`, [id, poster, amount, mode, hunter, createdHoursAgo]);
  return id;
}
const escrow = (u, b, amt) => svc1(`SELECT * FROM public.apply_escrow($1,$2,$3,'escrow','{}')`, [u, b, amt]);
async function release(hunter, b, amt) {
  const [{ id }] = await sup(`INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status, metadata) VALUES ($1,$2,'release',$3,'pending','{}') RETURNING id`, [hunter, b, amt]);
  await svc(`SELECT * FROM public.apply_release_tx($1,$2,$3)`, [id, hunter, amt]);
  return id;
}
async function refundEscrow(u, b, amt) {
  const [{ id }] = await sup(`INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status, metadata) VALUES ($1,$2,'refund',$3,'pending','{}') RETURNING id`, [u, b, amt]);
  await svc(`SELECT * FROM public.apply_refund_tx($1,$2,$3)`, [id, u, amt]);
  return id;
}
const beginWithdrawal = (u, amt) =>
  svc1(`SELECT * FROM public.begin_legacy_withdrawal($1,$2,'w','standard',$3,'acct_x',NULL,'{}')`, [u, amt, `idem_${Math.random()}`]);
const row = async (id) => (await sup(`SELECT *, withdrawable_delta::numeric wd FROM public.wallet_transactions WHERE id=$1`, [id]))[0];

// The production deploy gate (deploy-edge-functions.yml runs
// scripts/check-rls-policies.js against production before any function
// deploy). These are this change's entries in supabase/security/rls-manifest.json:
// while they are missing from the database the gate fails, so the edge
// functions that need the new column and RPCs cannot ship before both
// migrations. Run the repo's own analyzer over a snapshot taken with the
// checker's queries.
const { analyze } = createRequire(import.meta.url)('./rls-policy-check/rules.js');
const MANIFEST = JSON.parse(read('supabase/security/rls-manifest.json'));
const GATE_TABLES = ['account_signup_ips', 'wallet_payment_failures', 'wallet_withdrawable_backfill'];
const GATE_FUNCTIONS = [
  'wallet_move(uuid,numeric,numeric)', 'wallet_debit_spend(uuid,uuid,numeric)', 'account_created_at(uuid)',
  'account_signup_ip(uuid)', 'wallet_release_hold_reasons(uuid,uuid)', 'wallet_credit_release(uuid,uuid,numeric)',
  'wallet_credit_escrow_refund(uuid,uuid,numeric)', 'update_earned_balance(uuid,numeric,uuid)', 'update_balance(uuid,numeric)',
  'withdraw_balance(uuid,numeric)', 'apply_deposit(uuid,numeric,text,jsonb)', 'apply_escrow(uuid,uuid,numeric,text,jsonb)',
  'apply_release_tx(uuid,uuid,numeric)', 'apply_refund_tx(uuid,uuid,numeric)', 'apply_refund(uuid,numeric,text,text,text,jsonb)',
  'apply_dispute_loss_transaction(uuid,numeric,text,text,text)',
  'admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid,boolean)',
  'begin_legacy_withdrawal(uuid,numeric,text,text,text,text,numeric,jsonb)', 'fail_legacy_withdrawal(uuid,uuid,text,text,jsonb)',
  'retry_failed_withdrawal(uuid,uuid,numeric)', 'record_payment_failure(uuid,text,text,text,text,text,boolean)',
  'wallet_uncleared_earnings_hold(uuid)', 'begin_wallet_card_refund(uuid,numeric,integer)', 'complete_wallet_card_refund(uuid,text,text)',
  'fn_profiles_withdrawable_follow_balance()', 'wallet_withdrawable_backfill(boolean)', 'wallet_withdrawable_backfill_revert()',
  'wallet_withdrawable_reconciliation()', 'admin_clear_earnings_hold(uuid,text)', 'admin_approve_bounty_cancellation(uuid,text)',
  'fn_release_wallet_escrow_for_dispute(integer)', 'fn_refund_wallet_escrow_for_dispute(integer)',
];
// Signatures these migrations create that a LATER migration replaced. The
// manifest follows the latest signature (that is what production has), so
// this harness, which stops at the two-balances migrations, checks the old
// one against the new entry's rules, and does not count the new one as
// "removed". Each entry names the later migration, which must define it.
const SUPERSEDED = {
  'admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid,boolean)': {
    by: 'admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid,boolean,uuid)',
    migration: '20261207220100_admin_adjustment_actor_and_bounty.sql',
    defines: 'p_bounty_id',
  },
};
for (const [oldSig, s] of Object.entries(SUPERSEDED)) {
  const later = read(`supabase/migrations/${s.migration}`);
  const name = oldSig.slice(0, oldSig.indexOf('('));
  if (!later.includes(`FUNCTION public.${name}(`) || !later.includes(s.defines)) {
    throw new Error(`${s.migration} no longer defines ${s.by}; update SUPERSEDED`);
  }
}
const gateManifest = {
  protected: Object.fromEntries(GATE_TABLES.map((t) => [t, MANIFEST.protected[t]])),
  functions: GATE_FUNCTIONS.map((sig) => {
    const own = MANIFEST.functions.find((f) => f.signature === sig);
    if (own) return own;
    const later = SUPERSEDED[sig] && MANIFEST.functions.find((f) => f.signature === SUPERSEDED[sig].by);
    return later ? { ...later, signature: sig } : null;
  }).filter(Boolean),
};
const SUPERSEDING = new Set(Object.values(SUPERSEDED).map((s) => s.by));
async function gateErrors() {
  const q = async (sql) => (await db.query(sql)).rows;
  const snap = {
    policies: await q(`SELECT tablename, policyname, permissive, cmd, roles::text AS roles, qual, with_check FROM pg_policies WHERE schemaname = 'public'`),
    grants: await q(`SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')`),
    triggers: await q(`SELECT c.relname AS table_name, t.tgname, t.tgenabled::text AS enabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND NOT t.tgisinternal`),
    columns: await q(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`),
    tables: await q(`SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`),
    column_grants: [],
    functions: await q(`SELECT p.oid::regprocedure::text AS signature,
        array(SELECT x.grantee::regrole::text FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.privilege_type = 'EXECUTE' AND x.grantee <> 0) AS grantees,
        EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.privilege_type = 'EXECUTE' AND x.grantee = 0) AS public_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'`),
  };
  for (const f of snap.functions) if (f.public_execute) f.grantees.push('anon', 'authenticated', 'PUBLIC');
  // Tier 1 only (protected tables and functions). The ratchet's "new finding"
  // lines come from this harness's simplified base grants and the empty
  // baseline, not from the migration; production has its own baseline.
  return analyze(snap, gateManifest).errors.filter((e) => !e.startsWith('new finding'));
}

const ADMIN = uid(999);

// ═══ 1. BEFORE: production's functions ═══════════════════════════════════════
console.log('\n1. Before the migration (production bodies)');
const PAT = await user(1, { name: 'one_account' });
await deposit(PAT, 45, 'fp_pat');
const before1 = await err(() => svc(`SELECT public.withdraw_balance($1, 45)`, [PAT]));
check('defect reproduced: a $45 top-up can be withdrawn straight back', before1 === null, before1?.message);

// Pre-migration history for the backfill.
const OLDH = await user(2, { name: 'earned_before' });     // earned 40, withdrew 10 -> 30
const OLDP = await user(3, { name: 'poster_before' });
await deposit(OLDP, 100);
const b0 = await bounty(1, OLDP, 40, { mode: 'at_post', hunter: OLDH });     // trigger escrows 40
await release(OLDH, b0, 40);
await svc(`SELECT public.withdraw_balance($1, 10)`, [OLDH]);
await sup(`INSERT INTO public.wallet_transactions (user_id, type, amount, status) VALUES ($1,'withdrawal',-10,'completed')`, [OLDH]);
const SUSP = await user(4, { name: 'suspended_before', status: 'suspended' });
await sup(`UPDATE public.profiles SET account_status='active' WHERE id=$1`, [SUSP]);
const b1 = await bounty(2, OLDP, 20, { mode: 'at_post', hunter: SUSP });
await release(SUSP, b1, 20);
await sup(`UPDATE public.profiles SET account_status='suspended' WHERE id=$1`, [SUSP]);
const MIXED = await user(5, { name: 'mixed_before' });    // earned 15, deposited 25, pending withdrawal 5
await deposit(MIXED, 25);
const b2 = await bounty(3, OLDP, 15, { mode: 'at_post', hunter: MIXED });
await release(MIXED, b2, 15);
await svc(`SELECT * FROM public.begin_legacy_withdrawal($1, 5, 'w', 'standard', 'idem_mixed', 'acct', NULL, '{}')`, [MIXED]);
const ADJ = await user(6, { name: 'adjusted_before' });   // admin credit 12 (counts as earned under the formula)
await user(999, { name: 'admin' });
await svc(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,12,'goodwill','adj_key_0001',NULL)`, [ADMIN, ADJ]);

check('rls-manifest lists every gated function and table',
  gateManifest.functions.length === GATE_FUNCTIONS.length && GATE_TABLES.every((t) => MANIFEST.protected[t]),
  GATE_FUNCTIONS.filter((f) => !gateManifest.functions.some((m) => m.signature === f)));
const gateBefore = await gateErrors();
check('deploy gate FAILS before the migrations (new functions and tables missing)',
  gateBefore.some((e) => e === 'function wallet_move(uuid,numeric,numeric) is missing') &&
  gateBefore.some((e) => e === 'account_signup_ips: protected table does not exist') &&
  gateBefore.some((e) => e === 'function wallet_withdrawable_backfill(boolean) is missing'), gateBefore);

// ═══ 2. MIGRATION + BACKFILL ═════════════════════════════════════════════════
console.log('\n2. Migration and backfill');
const DEPLOYED_AT = (await db.query(`SELECT now()::text AS t`)).rows[0].t;
await db.exec(MIGRATION);
await db.exec(MIGRATION);
check('migration applies twice (idempotent)', true);
const gateSchemaOnly = await gateErrors();
check('deploy gate still FAILS with only the schema migration (backfill functions missing)',
  gateSchemaOnly.length > 0 && gateSchemaOnly.every((e) => /wallet_withdrawable_(backfill|reconciliation)|wallet_withdrawable_backfill: protected/.test(e)), gateSchemaOnly);
await db.exec(BACKFILL);
// The velocity threshold change (5 failed top-ups) follows both.
await db.exec(VELOCITY);
await db.exec(VELOCITY);
check('velocity migration applies twice (idempotent)', true);
const gateAfter = await gateErrors();
check('deploy gate PASSES once both migrations are applied', gateAfter.length === 0, gateAfter);

// The gate above checks only this change's own entries. The whole manifest
// must also hold after the migrations: an entry for a signature they drop
// (admin_apply_balance_adjustment's old 6-argument form) would fail the
// production check forever and block every edge deploy. Every manifest
// signature of a function these migrations create or drop must exist.
const touchedNames = new Set(
  [...`${MIGRATION}\n${BACKFILL}`.matchAll(/(?:CREATE(?: OR REPLACE)?|DROP) FUNCTION(?: IF EXISTS)? public\.([a-z0-9_]+)\s*\(/gi)]
    .map((m) => m[1].toLowerCase())
);
const liveSignatures = new Set(
  (await db.query(`SELECT p.oid::regprocedure::text AS s FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'`))
    .rows.map((r) => r.s.replace(/^public\./, '').replace(/, /g, ','))
);
const staleManifest = MANIFEST.functions
  .map((f) => f.signature)
  .filter((sig) => touchedNames.has(sig.slice(0, sig.indexOf('(')).toLowerCase()) && !liveSignatures.has(sig))
  // Defined by a later migration this harness does not apply (see SUPERSEDED).
  .filter((sig) => !SUPERSEDING.has(sig));
check('no rls-manifest entry names a signature the migrations removed', staleManifest.length === 0, staleManifest);

check('every withdrawable_balance is 0 straight after the schema migration',
  (await sup(`SELECT count(*)::int n FROM public.profiles WHERE withdrawable_balance <> 0`))[0].n === 0);

const dry = await svc(`SELECT * FROM public.wallet_withdrawable_backfill(false)`);
const dryBy = Object.fromEntries(dry.map((r) => [r.user_id, num(r.new_withdrawable)]));
check('dry run: earned 40 - withdrawn 10 -> 30', dryBy[OLDH] === 30, dry);
check('dry run: suspended account -> 0', dryBy[SUSP] === 0);
check('dry run: top-up withdrawn before the migration (balance 0) is not listed', !(PAT in dryBy));
check('dry run: earned 15 - pending 5, deposit excluded -> 10', dryBy[MIXED] === 10, dryBy[MIXED]);
check('dry run: admin adjustment counts -> 12', dryBy[ADJ] === 12);
check('dry run writes nothing', (await sup(`SELECT count(*)::int n FROM public.profiles WHERE withdrawable_balance <> 0`))[0].n === 0
  && (await sup(`SELECT count(*)::int n FROM public.wallet_withdrawable_backfill`))[0].n === 0);

await svc(`SELECT * FROM public.wallet_withdrawable_backfill(true)`);
check('apply sets the dry-run values', (await bw(OLDH))[1] === 30 && (await bw(MIXED))[1] === 10 && (await bw(ADJ))[1] === 12 && (await bw(SUSP))[1] === 0);
const reapply = await err(() => svc(`SELECT * FROM public.wallet_withdrawable_backfill(true)`));
check('second apply is refused', reapply && /already applied/.test(reapply.message), reapply?.message);
await svc(`SELECT public.wallet_withdrawable_backfill_revert()`);
check('revert puts the values back', (await bw(OLDH))[1] === 0 && (await bw(ADJ))[1] === 0);
await svc(`SELECT * FROM public.wallet_withdrawable_backfill(true)`);
check('re-apply after revert works', (await bw(OLDH))[1] === 30);

async function driftRows() {
  return (await svc(`SELECT user_id, drift::numeric d, bounds_ok FROM public.wallet_withdrawable_reconciliation()`))
    .filter((r) => num(r.d) !== 0 || !r.bounds_ok);
}
check('reconciliation: no drift after backfill', (await driftRows()).length === 0, await driftRows());

// ═══ 3. AFTER ════════════════════════════════════════════════════════════════
console.log('\n3a. One account: top-up, post, delete, withdraw');
const P1 = await user(10, { name: 'p1' });
await deposit(P1, 45, 'fp_p1');
check('deposit: balance +45, withdrawable unchanged', eq(await bw(P1), [45, 0]));
const b10 = await bounty(10, P1, 35);
const e10 = await escrow(P1, b10, 35);
await refundEscrow(P1, b10, 35);
check('post + delete: back to 45 / 0', eq(await bw(P1), [45, 0]));
const w10 = await err(() => svc(`SELECT public.withdraw_balance($1, 45)`, [P1]));
check('withdraw of the top-up is refused', w10 && /Insufficient withdrawable/.test(w10.message), w10?.message);
const w10b = await err(() => beginWithdrawal(P1, 45));
check('begin_legacy_withdrawal refused too, no row left behind', w10b !== null &&
  (await sup(`SELECT count(*)::int n FROM public.wallet_transactions WHERE user_id=$1 AND type='withdrawal'`, [P1]))[0].n === 0);

console.log('\n3b. Release, escrow split, exact reversal');
const POSTER = await user(20, { name: 'poster' });
const H = await user(21, { name: 'hunter' });
await deposit(POSTER, 500, 'fp_poster');
const b20 = await bounty(20, POSTER, 30, { hunter: H, createdHoursAgo: 200 });
const r20 = await release(H, b20, 30);
check('release: balance +30, withdrawable +30', eq(await bw(H), [30, 30]));
check('release row withdrawable_delta = 30', num((await row(r20)).wd) === 30);
check('clean pair: no review row', (await sup(`SELECT count(*)::int n FROM public.trust_review_queue WHERE hunter_id=$1`, [H]))[0].n === 0);
await deposit(H, 20, 'fp_h');
check('deposit: 50 / 30', eq(await bw(H), [50, 30]));
const b21 = await bounty(21, H, 35);
const e21 = await escrow(H, b21, 35);
const er = await row(e21.transaction_id);
check('escrow 35 spends added 20 first, then 15 earned: 15 / 15', eq(await bw(H), [15, 15]), await bw(H));
check('escrow row records the split', num(er.wd) === -15 && Number(er.metadata.funded_from.added) === 20 && Number(er.metadata.funded_from.earned) === 15, er.metadata);
const rf21 = await refundEscrow(H, b21, 35);
check('full escrow refund returns each part exactly: 50 / 30', eq(await bw(H), [50, 30]), await bw(H));
const rr = await row(rf21);
check('refund row records returned_to', num(rr.wd) === 15 && Number(rr.metadata.returned_to.earned) === 15);
// partial refunds
const b22 = await bounty(22, H, 35);
await escrow(H, b22, 35);
await refundEscrow(H, b22, 10);
check('partial refund returns added money first: 25 / 15', eq(await bw(H), [25, 15]), await bw(H));
await refundEscrow(H, b22, 25);
check('the rest returns the remaining added + earned: 50 / 30', eq(await bw(H), [50, 30]), await bw(H));

console.log('\n3c. Withdrawals');
const over = await err(() => svc(`SELECT public.withdraw_balance($1, 31)`, [H]));
check('withdrawal above withdrawable refused (balance 50, withdrawable 30, asked 31)', over && over.code === '23514', over?.message);
await sup(`UPDATE public.profiles SET balance_on_hold = 5 WHERE id=$1`, [H]);
const held = await err(() => svc(`SELECT public.withdraw_balance($1, 26)`, [H]));
check('limit is withdrawable - balance_on_hold (25)', held !== null);
await sup(`UPDATE public.profiles SET balance_on_hold = 0 WHERE id=$1`, [H]);
const wd = await beginWithdrawal(H, 30);
check('withdraw 30: 20 / 0', eq(await bw(H), [20, 0]));
check('withdrawal row withdrawable_delta = -30', num((await row(wd.tx_id)).wd) === -30);
await svc(`SELECT * FROM public.fail_legacy_withdrawal($1,$2)`, [wd.tx_id, H]);
check('failed withdrawal comes back as earned: 50 / 30, row nets to 0', eq(await bw(H), [50, 30]) && num((await row(wd.tx_id)).wd) === 0);
await svc(`SELECT * FROM public.retry_failed_withdrawal($1,$2,30)`, [wd.tx_id, H]);
check('retry debits both again: 20 / 0, row -30', eq(await bw(H), [20, 0]) && num((await row(wd.tx_id)).wd) === -30);
await sup(`UPDATE public.wallet_transactions SET status='failed' WHERE id=$1`, [wd.tx_id]);
await svc(`SELECT public.update_earned_balance($1, 30, $2)`, [H, wd.tx_id]);
check('update_earned_balance (webhook transfer failure): 50 / 30, row 0', eq(await bw(H), [50, 30]) && num((await row(wd.tx_id)).wd) === 0);
await svc(`SELECT public.update_earned_balance($1, -30, $2)`, [H, wd.tx_id]);
check('update_earned_balance(-) (settled outside Stripe): 20 / 0', eq(await bw(H), [20, 0]));
const negEarned = await err(() => svc(`SELECT public.update_earned_balance($1, -1, NULL)`, [H]));
check('update_earned_balance cannot take more than is withdrawable', negEarned?.code === '23514');
await svc(`SELECT public.update_earned_balance($1, 30, $2)`, [H, wd.tx_id]);

const NEWB = await user(30, { name: 'newbie', ageHours: 10 });
await svc(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,10,'test','adj_key_newb',NULL,true)`, [ADMIN, NEWB]);
const young = await err(() => svc(`SELECT public.withdraw_balance($1, 5)`, [NEWB]));
check('account under 72 h: withdrawal refused whatever the balance', young && /account_too_new/.test(young.message), young?.message);
await sup(`UPDATE auth.users SET created_at = now() - interval '73 hours' WHERE id=$1`, [NEWB]);
check('same account at 73 h can withdraw', (await err(() => beginWithdrawal(NEWB, 5))) === null);

console.log('\n3d. Admin adjustments');
const A = await user(40, { name: 'adj' });
await svc(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,10,'r','adj_key_a001',NULL)`, [ADMIN, A]);
check('default (withdrawable=false): 10 / 0', eq(await bw(A), [10, 0]));
await svc(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,7,'r','adj_key_a002',NULL,true)`, [ADMIN, A]);
check('withdrawable=true: 17 / 7', eq(await bw(A), [17, 7]));
await svc(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,-3,'r','adj_key_a003',NULL,true)`, [ADMIN, A]);
check('negative withdrawable: 14 / 4', eq(await bw(A), [14, 4]));
await svc(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,-12,'r','adj_key_a004',NULL)`, [ADMIN, A]);
check('negative spendable: added 10 first, then 2 earned: 2 / 2', eq(await bw(A), [2, 2]), await bw(A));
const rep = await err(() => svc(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,7,'r','adj_key_a002',NULL,false)`, [ADMIN, A]));
check('replay with a different withdrawable flag is refused', rep?.code === '23505');
const rep2 = await svc1(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,7,'r','adj_key_a002',NULL,true)`, [ADMIN, A]);
check('exact replay is a no-op', rep2.replayed === true && eq(await bw(A), [2, 2]));

console.log('\n3e. Linked or new pairs: earnings hold');
// The two-account cycle: shared card.
const LP = await user(50, { name: 'linked_poster' });
const LH = await user(51, { name: 'linked_hunter' });
await deposit(LP, 725, 'fp_shared');
await deposit(LH, 1, 'fp_shared');
const b50 = await bounty(50, LP, 530, { hunter: LH, createdHoursAgo: 200 });
await escrow(LP, b50, 530);
const r50 = await release(LH, b50, 503.5);
check('shared card: release is spendable, not withdrawable (504.50 / 0)', eq(await bw(LH), [504.5, 0]), await bw(LH));
const q50 = await sup(`SELECT * FROM public.trust_review_queue WHERE kind='wallet_earnings_hold' AND hunter_id=$1`, [LH]);
check('shared card: review row written', q50.length === 1 && q50[0].reason_code === 'shared_card' && q50[0].facts.transaction_id === r50, q50);
check('release row carries the hold', (await row(r50)).metadata.earnings_hold.reasons.includes('shared_card'));
check('linked hunter cannot cash out $500', (await err(() => svc(`SELECT public.withdraw_balance($1, 500)`, [LH]))) !== null);
check('linked poster cannot cash out the top-up either', (await err(() => svc(`SELECT public.withdraw_balance($1, 195)`, [LP]))) !== null);

// New poster.
const NP = await user(52, { name: 'new_poster', ageHours: 5 });
await deposit(NP, 50, 'fp_np');
const b52 = await bounty(52, NP, 20, { hunter: H, createdHoursAgo: 1 });
await escrow(NP, b52, 20);
const hBefore = await bw(H);
await release(H, b52, 18);
check('poster under 72 h at publish: held', eq(await bw(H), [hBefore[0] + 18, hBefore[1]]));
check('poster_account_new review row', (await sup(`SELECT reason_code FROM public.trust_review_queue WHERE bounty_id=$1`, [b52]))[0]?.reason_code === 'poster_account_new');

// Shared first session IP.
const IP1 = await user(53, { name: 'ip_poster', ip: '203.0.113.7' });
const IP2 = await user(54, { name: 'ip_hunter', ip: '203.0.113.7' });
await deposit(IP1, 40, 'fp_ip1');
const b53 = await bounty(53, IP1, 10, { hunter: IP2, createdHoursAgo: 200 });
await escrow(IP1, b53, 10);
await release(IP2, b53, 9);
check('shared first-seen IP: held', eq(await bw(IP2), [9, 0]));
// Shared device id.
const D1 = await user(55, { name: 'dev_poster' });
const D2 = await user(56, { name: 'dev_hunter' });
await sup(`INSERT INTO public.push_tokens (user_id, device_id) VALUES ($1,'device-1'),($2,'device-1')`, [D1, D2]);
await deposit(D1, 40, 'fp_d1');
const b55 = await bounty(55, D1, 10, { hunter: D2, createdHoursAgo: 200 });
await escrow(D1, b55, 10);
await release(D2, b55, 9);
check('shared device id: held', eq(await bw(D2), [9, 0]));
const reasonsD = (await sup(`SELECT facts->'reasons' r FROM public.trust_review_queue WHERE bounty_id=$1`, [b55]))[0]?.r;
check('device review row lists shared_device', Array.isArray(reasonsD) && reasonsD.includes('shared_device'), reasonsD);

// Clearing a hold.
const qid = q50[0].id;
const notAdmin = await err(() => as('authenticated', LH, `SELECT * FROM public.admin_clear_earnings_hold($1)`, [qid]));
check('only an admin can clear a hold', notAdmin !== null);
const cleared = (await as('authenticated', ADMIN, `SELECT * FROM public.admin_clear_earnings_hold($1, 'checked')`, [qid]))[0];
check('admin clears the hold: 503.50 becomes withdrawable', num(cleared.moved) === 503.5 && eq(await bw(LH), [504.5, 503.5]), cleared);
check('hold review row resolved', (await sup(`SELECT status FROM public.trust_review_queue WHERE id=$1`, [qid]))[0].status === 'resolved');
const again = (await as('authenticated', ADMIN, `SELECT * FROM public.admin_clear_earnings_hold($1)`, [qid]))[0];
check('clearing twice moves nothing', num(again.moved) === 0 && eq(await bw(LH), [504.5, 503.5]));
check('clearing stamps the release row', !!(await row(r50)).metadata.earnings_hold.cleared_at);
check('nothing of the linked hunter\'s is held after clearing',
  num((await svc1(`SELECT public.wallet_uncleared_earnings_hold($1) AS h`, [LH])).h) === 0);

console.log('\n3e2. Held earnings never go back to a card');
// The hunter spends their own top-up, then is paid under a hold. The held
// money is spendable, but it is not money they added.
const HT = await user(170, { name: 'held_third_party' });
const HH = await user(171, { name: 'held_hunter' });
const HP = await user(172, { name: 'held_new_poster', ageHours: 10 });
await deposit(HH, 500, 'fp_hh_own', 10);
const b70 = await bounty(170, HH, 500, { hunter: HT, createdHoursAgo: 200 });
await escrow(HH, b70, 500);
await release(HT, b70, 500);
await deposit(HP, 500, 'fp_hp');
const b71 = await bounty(171, HP, 500, { hunter: HH, createdHoursAgo: 1 });
await escrow(HP, b71, 500);
const r71 = await release(HH, b71, 500);
check('release held (new poster): 500 / 0', eq(await bw(HH), [500, 0]), await bw(HH));
check('held amount reported', num((await svc1(`SELECT public.wallet_uncleared_earnings_hold($1) AS h`, [HH])).h) === 500);
const heldAll = await err(() => svc(`SELECT public.begin_wallet_card_refund($1, NULL)`, [HH]));
check('card refund of held earnings refused (nothing added is unspent)', heldAll && /nothing_to_refund/.test(heldAll.message), heldAll?.message);
const heldSome = await err(() => svc(`SELECT public.begin_wallet_card_refund($1, 1)`, [HH]));
check('even $1 of held earnings refused', heldSome && /refund_exceeds_unspent/.test(heldSome.message), heldSome?.message);
check('refusals move nothing', eq(await bw(HH), [500, 0]));
// Money the hunter adds afterwards is still theirs to send back.
await deposit(HH, 20, 'fp_hh_own');
const planHH = (await svc1(`SELECT public.begin_wallet_card_refund($1, NULL) AS p`, [HH])).p;
check('only the new 20 top-up goes back to the card', Number(planHH.refundable_before) === 20 &&
  eq(planHH.allocations.map((a) => Number(a.amount)), [20]) && eq(await bw(HH), [500, 0]), planHH);
// Closing the review any other way leaves the money held.
await sup(`UPDATE public.trust_review_queue SET status = 'resolved', resolution = 'no_action_needed', resolved_at = now()
            WHERE kind = 'wallet_earnings_hold' AND hunter_id = $1`, [HH]);
check('a review closed without "Allow cash out" keeps the money held',
  num((await svc1(`SELECT public.wallet_uncleared_earnings_hold($1) AS h`, [HH])).h) === 500 &&
  /nothing_to_refund/.test((await err(() => svc(`SELECT public.begin_wallet_card_refund($1, NULL)`, [HH])))?.message ?? ''));
check('and still cannot be cashed out', (await err(() => svc(`SELECT public.withdraw_balance($1, 1)`, [HH]))) !== null);
check('held release row not marked cleared', !(await row(r71)).metadata.earnings_hold.cleared_at);
// Cleared by an admin: cash-out-able, and still never a card refund.
const HH2 = await user(173, { name: 'held_hunter_two' });
const HP2 = await user(174, { name: 'held_new_poster_two', ageHours: 10 });
await deposit(HP2, 60, 'fp_hp2');
const b73 = await bounty(173, HP2, 60, { hunter: HH2, createdHoursAgo: 1 });
await escrow(HP2, b73, 60);
await release(HH2, b73, 60);
const q73 = (await sup(`SELECT id FROM public.trust_review_queue WHERE kind='wallet_earnings_hold' AND hunter_id=$1`, [HH2]))[0].id;
await as('authenticated', ADMIN, `SELECT * FROM public.admin_clear_earnings_hold($1, 'ok')`, [q73]);
check('cleared: 60 withdrawable, nothing held', eq(await bw(HH2), [60, 60]) &&
  num((await svc1(`SELECT public.wallet_uncleared_earnings_hold($1) AS h`, [HH2])).h) === 0);
check('cleared earnings are not a card refund either', /nothing_to_refund/.test((await err(() => svc(`SELECT public.begin_wallet_card_refund($1, NULL)`, [HH2])))?.message ?? ''));

console.log('\n3f. Dispute, cancellation, Stripe refund and dispute-loss paths');
const DP = await user(60, { name: 'disp_poster' });
const DH = await user(61, { name: 'disp_hunter' });
await deposit(DP, 100, 'fp_dp');
const b60 = await bounty(60, DP, 30, { hunter: DH, createdHoursAgo: 200 });
await escrow(DP, b60, 30);
await sup(`INSERT INTO public.bounty_disputes (id, bounty_id, status, winner) VALUES (60, $1, 'resolved_hunter_wins', 'hunter')`, [b60]);
await svc(`SELECT * FROM public.fn_release_wallet_escrow_for_dispute(60)`);
check('dispute release to a clean hunter is withdrawable', eq(await bw(DH), [30, 30]));
const b61 = await bounty(61, DH, 20);
await escrow(DH, b61, 20);
check('hunter spends earned money on a bounty: 10 / 10', eq(await bw(DH), [10, 10]));
await sup(`INSERT INTO public.bounty_disputes (id, bounty_id, status, winner) VALUES (61, $1, 'resolved_poster_wins', 'poster')`, [b61]);
await svc(`SELECT * FROM public.fn_refund_wallet_escrow_for_dispute(61)`);
check('dispute refund returns the earned part: 30 / 30', eq(await bw(DH), [30, 30]));
const b62 = await bounty(62, DH, 25);
await escrow(DH, b62, 25);
await sup(`UPDATE public.bounties SET status='cancellation_requested' WHERE id=$1`, [b62]);
await as('authenticated', ADMIN, `SELECT * FROM public.admin_approve_bounty_cancellation($1, 'ok')`, [b62]);
check('approved cancellation returns the earned part: 30 / 30', eq(await bw(DH), [30, 30]));
await deposit(DH, 10, 'fp_dh');
await svc(`SELECT * FROM public.apply_refund($1, -15, 're_1', 'ch_1', 'Payment refunded', '{}')`, [DH]);
check('Stripe charge refund debits added money first: 25 / 25', eq(await bw(DH), [25, 25]), await bw(DH));
const dl = await svc(`SELECT * FROM public.apply_dispute_loss_transaction($1, -5, 'loss', 'dp_1', 'pi_x')`, [DH]);
check('dispute loss works (was ambiguous) and spends: 20 / 20', dl.length === 1 && eq(await bw(DH), [20, 20]), await bw(DH));
const dl2 = await svc(`SELECT * FROM public.apply_dispute_loss_transaction($1, -5, 'loss', 'dp_1', 'pi_x')`, [DH]);
check('dispute loss is idempotent on the dispute id', dl2.length === 1 && eq(await bw(DH), [20, 20]));

console.log('\n3g. Legacy paths and the bounds');
const L = await user(70, { name: 'legacy' });
await svc(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,20,'r','adj_key_l001',NULL,true)`, [ADMIN, L]);
await svc(`SELECT public.update_balance($1, 5)`, [L]);
check('update_balance credit is spendable only: 25 / 20', eq(await bw(L), [25, 20]));
await svc(`SELECT public.update_balance($1, -8)`, [L]);
check('update_balance debit uses added money first: 17 / 17', eq(await bw(L), [17, 17]));
await db.exec(`SELECT set_config('app.bypass_profile_guard','on',false); UPDATE public.profiles SET balance = 12 WHERE id = '${L}'; SELECT set_config('app.bypass_profile_guard','off',false);`);
check('a direct balance UPDATE (fn_close_dispute_hold style) clamps withdrawable: 12 / 12', eq(await bw(L), [12, 12]));
const bad = await err(() => sup(`UPDATE public.profiles SET withdrawable_balance = 13 WHERE id = $1`, [L]));
check('CHECK: withdrawable above balance is rejected', bad && /profiles_withdrawable_balance_bounds/.test(bad.message), bad?.message);

const C = uid(71);
await sup(`INSERT INTO auth.users (id, created_at) VALUES ($1, now() - interval '30 days')`, [C]);
await as('authenticated', C, `INSERT INTO public.profiles (id, username, balance, withdrawable_balance) VALUES ($1, 'c', 0, 999)`, [C]).catch(() => {});
const cp = await prof(C);
check('client INSERT cannot start with withdrawable money', !cp || num(cp.w) === 0, cp);
const cw = await err(() => as('authenticated', H, `UPDATE public.profiles SET withdrawable_balance = 50 WHERE id = $1`, [H]));
check('client UPDATE of withdrawable_balance is blocked (42501)', cw?.code === '42501', cw?.message);

console.log('\n3h. Payment velocity');
const V = await user(80, { name: 'velocity' });
await svc(`SELECT * FROM public.record_payment_failure($1,'evt_1','pi_v1','wallet_deposit','card_declined','fraudulent',true)`, [V]);
await svc(`SELECT * FROM public.record_payment_failure($1,'evt_1','pi_v1','wallet_deposit','card_declined','fraudulent',true)`, [V]);
check('one fraud decline (redelivered) does not suspend', (await prof(V)).account_status === 'active');
const v2 = await svc1(`SELECT * FROM public.record_payment_failure($1,'evt_2','pi_v2','bounty_escrow','card_declined','fraudulent',true)`, [V]);
check('2 fraud declines in 24 h: suspended', v2.suspended === true && (await prof(V)).account_status === 'suspended');
check('velocity review row', (await sup(`SELECT count(*)::int n FROM public.trust_review_queue WHERE kind='payment_velocity' AND poster_id=$1`, [V]))[0].n === 1);
await svc(`SELECT * FROM public.record_payment_failure($1,'evt_3','pi_v3','wallet_deposit','card_declined','fraudulent',true)`, [V]);
check('still one open velocity row', (await sup(`SELECT count(*)::int n FROM public.trust_review_queue WHERE kind='payment_velocity' AND poster_id=$1`, [V]))[0].n === 1);
const T = await user(81, { name: 'topups' });
for (const e of ['t1', 't2', 't3', 't4']) await svc(`SELECT * FROM public.record_payment_failure($1,$2,'pi','wallet_deposit','card_declined','insufficient_funds',false)`, [T, e]);
check('4 failed top-ups: still active', (await prof(T)).account_status === 'active');
check('4 failed top-ups: no velocity review row', (await sup(`SELECT count(*)::int n FROM public.trust_review_queue WHERE kind='payment_velocity' AND poster_id=$1`, [T]))[0].n === 0);
const t5 = await svc1(`SELECT * FROM public.record_payment_failure($1,'t5','pi','wallet_deposit','card_declined','insufficient_funds',false)`, [T]);
check('5 failed top-ups in 24 h: suspended', t5.suspended === true && t5.top_up_failures === 5 && (await prof(T)).account_status === 'suspended', t5);
check('5 failed top-ups: review row says top_up_failures', (await sup(`SELECT reason_code FROM public.trust_review_queue WHERE kind='payment_velocity' AND poster_id=$1`, [T]))[0]?.reason_code === 'top_up_failures');
const TP = await user(84, { name: 'posting_failures' });
for (const e of ['p1', 'p2', 'p3', 'p4', 'p5']) await svc(`SELECT * FROM public.record_payment_failure($1,$2,'pi','bounty_escrow','card_declined','insufficient_funds',false)`, [TP, e]);
check('5 failed non-top-up (posting) charges do not suspend', (await prof(TP)).account_status === 'active');
const TR = await user(85, { name: 'redelivered' });
for (const e of ['r1', 'r2', 'r3', 'r4', 'r4']) await svc(`SELECT * FROM public.record_payment_failure($1,$2,'pi','wallet_deposit','card_declined','insufficient_funds',false)`, [TR, e]);
check('a redelivered event is counted once (4 distinct: still active)', (await prof(TR)).account_status === 'active');
const OLDF = await user(82, { name: 'old_failures' });
await sup(`INSERT INTO public.wallet_payment_failures (user_id, stripe_event_id, purpose, is_fraud, created_at) VALUES ($1,'o1','wallet_deposit',true, now()-interval '25 hours'),($1,'o2','wallet_deposit',true, now()-interval '26 hours')`, [OLDF]);
await svc(`SELECT * FROM public.record_payment_failure($1,'o3','pi','wallet_deposit','card_declined','fraudulent',true)`, [OLDF]);
check('failures older than 24 h do not count', (await prof(OLDF)).account_status === 'active');
const BAN = await user(83, { name: 'banned', status: 'banned' });
for (const e of ['b1', 'b2']) await svc(`SELECT * FROM public.record_payment_failure($1,$2,'pi','wallet_deposit','x','fraudulent',true)`, [BAN, e]);
check('banned stays banned', (await prof(BAN)).account_status === 'banned');

console.log('\n3i. Return unspent money to card');
const R = await user(90, { name: 'refunder' });
await deposit(R, 10, 'fp_r', 200);          // outside the 180-day window
await deposit(R, 20, 'fp_r', 30);
await deposit(R, 15, 'fp_r', 1);
const RP = await user(91, { name: 'refunder_poster' });
await deposit(RP, 50, 'fp_rp');
const b90 = await bounty(90, RP, 5, { hunter: R, createdHoursAgo: 200 });
await escrow(RP, b90, 5);
await release(R, b90, 5);
check('setup: 50 / 5', eq(await bw(R), [50, 5]));
const tooMuch = await err(() => svc(`SELECT public.begin_wallet_card_refund($1, 46)`, [R]));
check('cannot refund more than balance - withdrawable (45)', tooMuch && /refund_exceeds_unspent/.test(tooMuch.message), tooMuch?.message);
await sup(`UPDATE public.profiles SET balance_on_hold = 5 WHERE id=$1`, [R]);
const tooMuchHold = await err(() => svc(`SELECT public.begin_wallet_card_refund($1, 41)`, [R]));
check('balance_on_hold also comes off (limit 40)', tooMuchHold !== null);
await sup(`UPDATE public.profiles SET balance_on_hold = 0 WHERE id=$1`, [R]);
const plan = (await svc1(`SELECT public.begin_wallet_card_refund($1, NULL) AS p`, [R])).p;
const allocs = plan.allocations.map((a) => Number(a.amount));
check('refunds newest deposit first, each on its own payment intent', eq(allocs, [15, 20]) && plan.allocations[0].payment_intent_id !== plan.allocations[1].payment_intent_id, plan);
check('the deposit older than the window goes to support', Number(plan.support_amount) === 10, plan);
check('wallet debited for the card part only, earned untouched: 15 / 5', eq(await bw(R), [15, 5]), await bw(R));
const [a0, a1] = plan.allocations;
check('refund row is pending, withdrawable_delta 0', (await row(a0.tx_id)).status === 'pending' && num((await row(a0.tx_id)).wd) === 0);
await svc(`SELECT public.complete_wallet_card_refund($1, 're_ok', 'succeeded')`, [a0.tx_id]);
await svc(`SELECT public.complete_wallet_card_refund($1, 're_ok', 'succeeded')`, [a0.tx_id]);
check('succeeded refund completes (idempotent)', (await row(a0.tx_id)).status === 'completed' && (await row(a0.tx_id)).stripe_refund_id === 're_ok' && eq(await bw(R), [15, 5]));
await svc(`SELECT public.complete_wallet_card_refund($1, 're_bad', 'failed')`, [a1.tx_id]);
await svc(`SELECT public.complete_wallet_card_refund($1, 're_bad', 'failed')`, [a1.tx_id]);
check('failed refund puts the money back once, as added money: 35 / 5', eq(await bw(R), [35, 5]), await bw(R));
const late = await svc1(`SELECT public.complete_wallet_card_refund($1, 're_bad', 'succeeded') AS s`, [a1.tx_id]);
check('a late success after failure does not take it again', late.s === 'failed' && eq(await bw(R), [35, 5]));
const plan2 = (await svc1(`SELECT public.begin_wallet_card_refund($1, NULL) AS p`, [R])).p;
check('the failed deposit can be refunded again; the succeeded one cannot', eq(plan2.allocations.map((a) => Number(a.amount)), [20]) && Number(plan2.support_amount) === 10, plan2);
// After spending, only unspent added money is refundable.
const R2 = await user(92, { name: 'spender' });
await deposit(R2, 30, 'fp_r2', 2);
const b92 = await bounty(92, R2, 25);
await escrow(R2, b92, 25);
const plan3 = (await svc1(`SELECT public.begin_wallet_card_refund($1, NULL) AS p`, [R2])).p;
check('after spending 25 of a 30 top-up, 5 goes back', eq(plan3.allocations.map((a) => Number(a.amount)), [5]) && eq(await bw(R2), [0, 0]));
const nothing = await err(() => svc(`SELECT public.begin_wallet_card_refund($1, NULL)`, [R2]));
check('nothing left: refused', nothing && /nothing_to_refund/.test(nothing.message));
const RS = await user(93, { name: 'susp_refund' });
await deposit(RS, 10, 'fp_rs');
await sup(`UPDATE public.profiles SET account_status='suspended' WHERE id=$1`, [RS]);
check('suspended account: card refund off', /account_not_active/.test((await err(() => svc(`SELECT public.begin_wallet_card_refund($1, NULL)`, [RS])))?.message ?? ''));

console.log('\n3j. Grants');
for (const [role, fn] of [
  ['authenticated', `SELECT public.wallet_move('${H}', 1, 1)`],
  ['authenticated', `SELECT public.update_earned_balance('${H}', 1, NULL)`],
  ['authenticated', `SELECT public.begin_wallet_card_refund('${H}', NULL)`],
  ['authenticated', `SELECT public.wallet_uncleared_earnings_hold('${H}')`],
  ['anon', `SELECT public.withdraw_balance('${H}', 1)`],
  ['anon', `SELECT * FROM public.wallet_withdrawable_backfill(false)`],
  ['authenticated', `SELECT * FROM public.record_payment_failure('${H}','e','p','x','x','x',true)`],
]) {
  const e = await err(() => as(role, H, fn));
  check(`${role} cannot run ${fn.slice(7, 50)}…`, e && (e.code === '42501' || /permission denied/.test(e.message)), e?.message);
}

console.log('\n3k. Reconciliation');
const drift = await driftRows();
const onlyLegacy = drift.every((d) => d.user_id === L);
check('drift only where a balance changed without a ledger row (the deliberate direct UPDATE)', onlyLegacy && drift.length === 1, drift);
check('every profile within bounds', (await sup(`SELECT count(*)::int n FROM public.profiles WHERE withdrawable_balance < 0 OR withdrawable_balance > balance`))[0].n === 0);

console.log('\n3l. Post-deploy verification SQL (supabase/ops/wallet_two_balances_verify.sql)');
const v = await db.exec(VERIFY_SQL.replaceAll(":'deployed_at'", `'${DEPLOYED_AT}'::timestamptz`));
check('verify 1: no row outside the bounds', v[0].rows.length === 0);
check('verify 1: bounds CHECK exists and is validated', v[1].rows.length === 1 && v[1].rows[0].convalidated === true);
check('verify 2: reconciliation flags only the deliberate unrecorded UPDATE', v[2].rows.length === 1 && v[2].rows[0].user_id === L, v[2].rows);
check('verify 3: no withdrawal since deploy above earned money', v[3].rows.length === 0, v[3].rows);
check('verify 3: no withdrawal since deploy without a withdrawable_delta', v[4].rows.length === 0, v[4].rows);
check('verify 4: every held release has a review row', v[5].rows.length === 0, v[5].rows);
check('verify 4: every hold review row has a held release', v[6].rows.length === 0, v[6].rows);
check('verify 5: no release since deploy without a withdrawable_delta', v[7].rows.length === 0, v[7].rows);
check('verify 6: no card refund pending over an hour', v[8].rows.length === 0, v[8].rows);
const obs = v[9].rows[0];
check('verify 7: observed counts are reported',
  Number(obs.deposits_with_fingerprint) > 0 && Number(obs.review_rows) > 0 && Number(obs.card_refund_rows) > 0, obs);

// The checks must fire on bad rows, not only stay quiet on good ones. Plant a
// withdrawal of top-up money and a held release with no review row (as a
// bypassing writer would), check both are reported, then remove them.
const [{ id: badWd }] = await sup(`INSERT INTO public.wallet_transactions (user_id, type, amount, status, withdrawable_delta)
  VALUES ($1, 'withdrawal', -45, 'completed', -45) RETURNING id`, [P1]);
const [{ id: badRel }] = await sup(`INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status, withdrawable_delta, metadata)
  VALUES ($1, $2, 'release', 5, 'completed', 0, '{"earnings_hold":{"reasons":["shared_card"]}}') RETURNING id`, [H, b20]);
const vBad = await db.exec(VERIFY_SQL.replaceAll(":'deployed_at'", `'${DEPLOYED_AT}'::timestamptz`));
check('verify 3 catches a withdrawal above earned money', vBad[3].rows.some((r) => r.id === badWd), vBad[3].rows);
check('verify 4 catches a held release with no review row', vBad[5].rows.some((r) => r.release_id === badRel), vBad[5].rows);
await sup(`DELETE FROM public.wallet_transactions WHERE id IN ($1, $2)`, [badWd, badRel]);

// ═══ 4. ROLLBACK ═════════════════════════════════════════════════════════════
console.log('\n4. Rollback');
await db.exec(VELOCITY_ROLLBACK);
const T3 = await user(99, { name: 'velocity_rolled_back' });
for (const e of ['vr1', 'vr2', 'vr3']) await svc(`SELECT * FROM public.record_payment_failure($1,$2,'pi','wallet_deposit','card_declined','insufficient_funds',false)`, [T3, e]);
check('velocity rollback: 3 failed top-ups suspend again', (await prof(T3)).account_status === 'suspended');
await db.exec(BACKFILL_ROLLBACK);
await db.exec(ROLLBACK);
const gone = await sup(`SELECT count(*)::int n FROM information_schema.columns WHERE table_name IN ('profiles','wallet_transactions') AND column_name IN ('withdrawable_balance','withdrawable_delta')`);
check('columns dropped', gone[0].n === 0);
const P9 = await user(100, { name: 'after_rollback' });
await deposit(P9, 20);
check('old behaviour back: a top-up can be withdrawn again', (await err(() => svc(`SELECT public.withdraw_balance($1, 20)`, [P9]))) === null);
const adj6 = await err(() => svc(`SELECT * FROM public.admin_apply_balance_adjustment($1,$2,1,'r','adj_key_rb01',NULL)`, [ADMIN, P9]));
check('6-argument admin adjustment restored', adj6 === null, adj6?.message);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
