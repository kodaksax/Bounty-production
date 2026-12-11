/* scripts/verify-admin-audit-trail-pglite.js
 *
 * Functional checks for SEC-03 + FIN-02 (Admin Operations Audit 2026-12-01):
 *   supabase/migrations/20261207220000_admin_log_select_grants.sql
 *   supabase/migrations/20261207220100_admin_adjustment_actor_and_bounty.sql
 *   supabase/migrations/20261207220200_admin_action_log_notes.sql
 * on an in-process PostgreSQL (PGlite). It does not replace the staging run
 * (scripts/verify-admin-audit-trail-staging.mjs); it proves the SQL.
 *
 * Stand-in schema: Supabase roles, auth.uid()/auth.jwt()/auth.role() from
 * request.jwt.claims, auth.users, the live is_admin()/admin_assert_role(),
 * admin_action_log with prod's constraints, append-only trigger and
 * admin-only SELECT policy, payout_audit_log likewise, and minimal tables for
 * admin_bounty_detail. The pre-change admin_apply_balance_adjustment, view and
 * admin_bounty_detail come from the rollback file (which restores them), and
 * the tables start with production's grants (none for clients).
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-admin-audit-trail-pglite.js
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const M = (f) => path.join(ROOT, 'supabase/migrations', f);
const D = (f) => path.join(ROOT, 'supabase/rollbacks/production', f);
const MIG = [
  M('20261207220000_admin_log_select_grants.sql'),
  M('20261207220100_admin_adjustment_actor_and_bounty.sql'),
  M('20261207220200_admin_action_log_notes.sql'),
];
const DOWN = [
  D('20261207220200_admin_action_log_notes.down.sql'),
  D('20261207220100_admin_adjustment_actor_and_bounty.down.sql'),
  D('20261207220000_admin_log_select_grants.down.sql'),
];
const read = (p) => fs.readFileSync(p, 'utf8');

function loadPGlite() {
  const from = process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : __filename;
  const req = createRequire(from);
  return import(pathToFileURL(req.resolve('@electric-sql/pglite')).href).then((m) => m.PGlite);
}

/** Pre-change objects, from the rollback file (between BEGIN; and COMMIT;). */
function preChange() {
  const down = read(D('20261207220100_admin_adjustment_actor_and_bounty.down.sql'));
  const body = down.slice(down.indexOf('BEGIN;') + 'BEGIN;'.length, down.lastIndexOf('COMMIT;'));
  return body
    .replace('DROP FUNCTION IF EXISTS public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid, boolean, uuid);', '')
    .replace('DROP VIEW public.admin_bounty_financial_state;', '');
}

const SCHEMA = `
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT (auth.jwt() ->> 'sub')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt() ->> 'role' $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE auth.users (
  id uuid PRIMARY KEY, raw_app_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  deleted_at timestamptz, banned_until timestamptz);

-- live definitions (staging = prod, 2026-12-07)
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp' AS $$
  SELECT COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
     AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid()
                  AND COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin');
$$;
CREATE FUNCTION public.admin_assert_role() RETURNS void LANGUAGE plpgsql STABLE
SET search_path TO 'public', 'pg_temp' AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'admin role required' USING ERRCODE = '42501';
  END IF;
END; $$;
REVOKE EXECUTE ON FUNCTION public.is_admin(), public.admin_assert_role() FROM anon;

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, username text, display_name text,
  balance numeric NOT NULL DEFAULT 0, withdrawable_balance numeric NOT NULL DEFAULT 0,
  account_status text DEFAULT 'active', verification_status text DEFAULT 'pending', risk_level text DEFAULT 'low');

CREATE TYPE public.wallet_tx_type_enum AS ENUM
  ('escrow','release','refund','deposit','withdrawal','dispute_loss','admin_adjustment');

CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, title text, description text, amount numeric, is_for_honor boolean DEFAULT false,
  category text, location text, neighborhood text, zip_code text, work_type text,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), deadline timestamptz,
  completed_at timestamptz, is_stale boolean, stale_reason text, payment_architecture_version int DEFAULT 1,
  funding_mode text, status text NOT NULL DEFAULT 'open', poster_id uuid, user_id uuid, accepted_by uuid);

CREATE TABLE public.wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid, bounty_id uuid REFERENCES public.bounties(id) ON DELETE SET NULL,
  type public.wallet_tx_type_enum NOT NULL, amount numeric NOT NULL,
  status text NOT NULL DEFAULT 'pending', description text, idempotency_key text, metadata jsonb,
  withdrawable_delta numeric, created_at timestamptz DEFAULT now());

CREATE TABLE public.bounty_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid,
  stripe_charge_id text, stripe_transfer_id text);
CREATE TABLE public.bounty_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, source text, event_type text);
CREATE TABLE public.bounty_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, status text);
CREATE TABLE public.completion_submissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid);
CREATE TABLE public.reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), content_type text, content_id uuid, status text);
CREATE TABLE public.bounty_disputes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid);
CREATE TABLE public.admin_warnings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid);
CREATE FUNCTION public.admin_suspicious_listings() RETURNS TABLE(bounty_id uuid, reason text)
  LANGUAGE sql AS $$ SELECT NULL::uuid, NULL::text WHERE false $$;
CREATE FUNCTION public.fn_bounty_unsettled_escrow_reason(p_bounty_id uuid) RETURNS text
  LANGUAGE sql STABLE AS $$ SELECT NULL::text $$;

-- simplified money helpers with the live signatures
CREATE FUNCTION public.wallet_move(p_user_id uuid, p_balance_delta numeric, p_withdrawable_delta numeric,
  OUT new_balance numeric, OUT new_withdrawable numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
BEGIN
  UPDATE profiles SET balance = balance + p_balance_delta,
                      withdrawable_balance = withdrawable_balance + p_withdrawable_delta
   WHERE id = p_user_id RETURNING balance, withdrawable_balance INTO new_balance, new_withdrawable;
  IF NOT FOUND THEN RAISE EXCEPTION 'User not found' USING ERRCODE = 'P0002'; END IF;
  IF new_balance < 0 OR new_withdrawable < 0 THEN RAISE EXCEPTION 'Insufficient funds' USING ERRCODE = '23514'; END IF;
END; $$;
CREATE FUNCTION public.wallet_debit_spend(p_tx_id uuid, p_user_id uuid, p_amount numeric) RETURNS numeric
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE v numeric;
BEGIN
  SELECT m.new_balance INTO v FROM public.wallet_move(p_user_id, -p_amount, 0) m;
  RETURN v;
END; $$;
REVOKE EXECUTE ON FUNCTION public.wallet_move(uuid, numeric, numeric), public.wallet_debit_spend(uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;

-- admin_action_log as on prod
CREATE TABLE public.admin_action_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), admin_user_id uuid NOT NULL, action_type text NOT NULL,
  target_user_id uuid NOT NULL, target_transaction_id uuid, amount numeric, reason text NOT NULL,
  result text NOT NULL, metadata jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT admin_action_log_action_type_check CHECK (action_type = ANY (ARRAY['force_retry_withdrawal',
    'manual_balance_adjustment','mark_externally_settled_withdrawal','reverse_stripe_transfer',
    'run_stripe_balance_sync','acknowledge_reconciliation_finding','account_status_change','role_change',
    'id_verification_review','clear_earnings_hold'])),
  CONSTRAINT admin_action_log_result_check CHECK (result = ANY (ARRAY['success','failure'])));
ALTER TABLE public.admin_action_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_action_log_select_admin ON public.admin_action_log FOR SELECT TO authenticated
  USING ((SELECT public.is_admin() AS is_admin));
CREATE FUNCTION public.fn_admin_action_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'admin_action_log is append-only' USING ERRCODE = '42501'; END; $$;
CREATE TRIGGER trg_admin_action_log_append_only BEFORE DELETE OR UPDATE ON public.admin_action_log
  FOR EACH ROW EXECUTE FUNCTION public.fn_admin_action_log_append_only();

CREATE TABLE public.payout_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, event text, created_at timestamptz DEFAULT now());
ALTER TABLE public.payout_audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY payout_audit_log_select_admin ON public.payout_audit_log FOR SELECT TO authenticated
  USING ((SELECT public.is_admin() AS is_admin));
CREATE POLICY payout_audit_log_service_role_all ON public.payout_audit_log FOR ALL TO service_role USING (true) WITH CHECK (true);

-- production's grants: none for clients
REVOKE ALL ON public.admin_action_log, public.payout_audit_log FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.admin_action_log, public.payout_audit_log TO service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
`;

const ADMIN = '00000000-0000-0000-0000-0000000000a1';
const NONADMIN = '00000000-0000-0000-0000-0000000000b2'; // like 7fe2d00b: a real user, no admin role
const POSTER = '00000000-0000-0000-0000-0000000000c3';
const HELPER = '00000000-0000-0000-0000-0000000000d4';
const EXADMIN = '00000000-0000-0000-0000-0000000000e5'; // admin role but deleted
const BANNEDADMIN = '00000000-0000-0000-0000-0000000000f6';
const BOUNTY = '00000000-0000-0000-0000-0000000000b0';

let failures = 0;
function check(name, ok, info) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info !== undefined ? '  -- ' + JSON.stringify(info) : ''}`);
}

async function as(db, role, sub, sql, params, appRole) {
  const claims = JSON.stringify({
    role,
    ...(sub ? { sub } : {}),
    ...(appRole ? { app_metadata: { role: appRole } } : {}),
  });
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
const asAdmin = (db, sql, params) => as(db, 'authenticated', ADMIN, sql, params, 'admin');
const asUser = (db, sql, params) => as(db, 'authenticated', NONADMIN, sql, params);
const asAnon = (db, sql, params) => as(db, 'anon', null, sql, params);
const asService = (db, sql, params) => as(db, 'service_role', null, sql, params);

async function counts(db) {
  const r = await db.query(`SELECT (SELECT count(*) FROM wallet_transactions)::int wt,
                                   (SELECT count(*) FROM admin_action_log)::int log,
                                   (SELECT balance FROM profiles WHERE id = $1)::text helper_balance`, [HELPER]);
  return r.rows[0];
}

const ADJ = `SELECT * FROM public.admin_apply_balance_adjustment(
  p_admin_id => $1, p_user_id => $2, p_amount => $3, p_reason => $4, p_idempotency_key => $5,
  p_bounty_id => $6)`;
const ADJ_OLD_STYLE = `SELECT * FROM public.admin_apply_balance_adjustment(
  p_admin_id => $1, p_user_id => $2, p_amount => $3, p_reason => $4, p_idempotency_key => $5,
  p_related_transaction_id => NULL, p_withdrawable => false)`;

(async () => {
  const PGlite = await loadPGlite();
  const db = await PGlite.create();
  await db.exec(SCHEMA);
  await db.exec(preChange());

  await db.exec(`
    INSERT INTO auth.users (id, raw_app_meta_data, deleted_at, banned_until) VALUES
      ('${ADMIN}', '{"role":"admin"}', NULL, NULL),
      ('${NONADMIN}', '{}', NULL, NULL),
      ('${POSTER}', '{}', NULL, NULL),
      ('${HELPER}', '{}', NULL, NULL),
      ('${EXADMIN}', '{"role":"admin"}', now(), NULL),
      ('${BANNEDADMIN}', '{"role":"admin"}', NULL, now() + interval '10 years');
    INSERT INTO profiles (id, username, balance) VALUES
      ('${ADMIN}', 'admin', 0), ('${NONADMIN}', 'nonadmin', 0),
      ('${POSTER}', 'poster', 0), ('${HELPER}', 'helper', 503.50);
    INSERT INTO bounties (id, title, amount, status, poster_id, user_id, accepted_by)
      VALUES ('${BOUNTY}', 'Test bounty', 530, 'completed', '${POSTER}', '${POSTER}', '${HELPER}');
    INSERT INTO wallet_transactions (user_id, bounty_id, type, amount, status) VALUES
      ('${POSTER}', '${BOUNTY}', 'escrow', -530, 'completed'),
      ('${HELPER}', '${BOUNTY}', 'release', 503.50, 'completed');
    INSERT INTO admin_action_log (admin_user_id, action_type, target_user_id, reason, result)
      VALUES ('${ADMIN}', 'account_status_change', '${NONADMIN}', 'seed', 'success');
    INSERT INTO payout_audit_log (user_id, event) VALUES ('${HELPER}', 'withdrawal_failed');
  `);

  // ── Negative controls (pre-migration) ──
  let r = await asAdmin(db, `SELECT id FROM public.admin_action_log`);
  check('[before] admin cannot read admin_action_log (no grant: SEC-03 present)', r.error?.code === '42501', r.error ?? r.rows);
  r = await asService(db, ADJ_OLD_STYLE, [NONADMIN, HELPER, 1, 'x', 'before-key-0001']);
  check('[before] service role can attribute an adjustment to a non-admin (FIN-02 present)', !r.error, r.error);
  await db.exec(`ALTER TABLE admin_action_log DISABLE TRIGGER trg_admin_action_log_append_only;
                 DELETE FROM admin_action_log WHERE reason = 'x';
                 ALTER TABLE admin_action_log ENABLE TRIGGER trg_admin_action_log_append_only;
                 DELETE FROM wallet_transactions WHERE idempotency_key = 'before-key-0001';
                 UPDATE profiles SET balance = 503.50 WHERE id = '${HELPER}';`);

  // ── Apply ──
  for (const f of MIG) await db.exec(read(f));

  // SEC-03
  r = await asAdmin(db, `SELECT id FROM public.admin_action_log`);
  check('SEC-03 admin reads admin_action_log: >= 1 row', !r.error && r.rows.length >= 1, r.error ?? r.rows.length);
  r = await asUser(db, `SELECT id FROM public.admin_action_log`);
  check('SEC-03 non-admin reads admin_action_log: 0 rows, no error', !r.error && r.rows.length === 0, r.error ?? r.rows.length);
  r = await asAnon(db, `SELECT id FROM public.admin_action_log`);
  check('SEC-03 anon reads admin_action_log: permission error', r.error?.code === '42501', r.error ?? r.rows);
  r = await asAdmin(db, `SELECT id FROM public.payout_audit_log`);
  check('SEC-03 admin reads payout_audit_log: >= 1 row', !r.error && r.rows.length >= 1, r.error ?? r.rows.length);
  r = await asUser(db, `SELECT id FROM public.payout_audit_log`);
  check('SEC-03 non-admin reads payout_audit_log: 0 rows', !r.error && r.rows.length === 0, r.error);
  r = await asAnon(db, `SELECT id FROM public.payout_audit_log`);
  check('SEC-03 anon reads payout_audit_log: permission error', r.error?.code === '42501', r.error ?? r.rows);
  r = await asAdmin(db, `INSERT INTO public.admin_action_log (admin_user_id, action_type, target_user_id, reason, result)
                         VALUES ($1, 'role_change', $1, 'forged', 'success')`, [ADMIN]);
  check('SEC-03 even an admin cannot write admin_action_log directly', r.error?.code === '42501', r.error ?? r);
  r = await asUser(db, `TRUNCATE public.payout_audit_log`);
  check('SEC-03 authenticated cannot TRUNCATE payout_audit_log', r.error?.code === '42501', r.error ?? r);

  // FIN-02: actor must be a live admin
  for (const [label, actor] of [['non-admin', NONADMIN], ['deleted admin', EXADMIN], ['banned admin', BANNEDADMIN]]) {
    const before = await counts(db);
    r = await asService(db, ADJ, [actor, HELPER, -503.5, 'clawback', `key-${label.replace(' ', '-')}-01`, BOUNTY]);
    const after = await counts(db);
    check(`FIN-02 service role with ${label} p_admin_id -> 42501, no ledger/audit row, balance unchanged`,
      r.error?.code === '42501' && JSON.stringify(before) === JSON.stringify(after), r.error ?? after);
  }
  r = await asUser(db, ADJ, [ADMIN, HELPER, 1, 'x', 'key-client-0001', null]);
  check('FIN-02 authenticated cannot EXECUTE the adjustment RPC', r.error?.code === '42501', r.error ?? r);
  r = await asAnon(db, ADJ, [ADMIN, HELPER, 1, 'x', 'key-anon-00001', null]);
  check('FIN-02 anon cannot EXECUTE the adjustment RPC', r.error?.code === '42501', r.error ?? r);
  r = await asService(db, ADJ, [ADMIN, HELPER, 1, 'x', 'key-nobounty-01', '00000000-0000-0000-0000-00000000dead']);
  check('FIN-02 unknown p_bounty_id -> 22023', r.error?.code === '22023', r.error ?? r);
  r = await asService(db, ADJ, [ADMIN, ADMIN, 1, 'x', 'key-self-000001', null]);
  check('FIN-02 self-adjust still blocked (42501)', r.error?.code === '42501', r.error ?? r);

  // FIN-02: linked adjustment shows in the bounty money block
  r = await asService(db, ADJ, [ADMIN, HELPER, -503.5, 'Clawback: release reversed', 'key-clawback-01', BOUNTY]);
  check('FIN-02 admin adjustment with p_bounty_id applies', !r.error && r.rows[0].replayed === false && Number(r.rows[0].new_balance) === 0, r.error ?? r.rows);
  const txId = r.rows?.[0]?.transaction_id;
  r = await asService(db, ADJ, [ADMIN, POSTER, 530, 'Return to poster', 'key-return-0001', BOUNTY]);
  const links = (await db.query(
    `SELECT (SELECT bounty_id FROM wallet_transactions WHERE id = $1) AS wt_bounty,
            (SELECT target_bounty_id FROM admin_action_log WHERE metadata ->> 'ledger_transaction_id' = $1::text) AS log_bounty,
            (SELECT metadata ->> 'bounty_id' FROM admin_action_log WHERE metadata ->> 'ledger_transaction_id' = $1::text) AS log_meta`,
    [txId])).rows[0];
  check('FIN-02 bounty stored on ledger row, audit row column and audit metadata',
    links.wt_bounty === BOUNTY && links.log_bounty === BOUNTY && links.log_meta === BOUNTY, links);
  r = await asAdmin(db, `SELECT public.admin_bounty_detail($1) AS d`, [BOUNTY]);
  const fin = r.rows?.[0]?.d?.financial;
  check('FIN-02 admin_bounty_detail money block lists both adjustments (helper -503.50, poster +530)',
    !r.error && fin && Number(fin.adjustment_count) === 2 && Number(fin.adjustment_amount) === 26.5 &&
      fin.adjustments.length === 2 && Number(fin.adjustments[0].amount) === -503.5 && fin.adjustments[0].username === 'helper' &&
      Number(fin.release_amount) === 503.5,
    r.error ?? fin);
  r = await asUser(db, `SELECT public.admin_bounty_detail($1) AS d`, [BOUNTY]);
  check('admin_bounty_detail still refuses a non-admin (42501)', r.error?.code === '42501', r.error ?? r);
  r = await asAnon(db, `SELECT public.admin_bounty_detail($1) AS d`, [BOUNTY]);
  check('admin_bounty_detail: anon refused', !!r.error, r.error ?? r);

  // Replay unchanged
  let before = await counts(db);
  r = await asService(db, ADJ, [ADMIN, HELPER, -503.5, 'Clawback: release reversed', 'key-clawback-01', BOUNTY]);
  let after = await counts(db);
  check("replay with the same key returns replayed and writes nothing",
    !r.error && r.rows[0].replayed === true && r.rows[0].transaction_id === txId && JSON.stringify(before) === JSON.stringify(after),
    r.error ?? r.rows);
  r = await asService(db, ADJ, [ADMIN, HELPER, -503.5, 'Clawback: release reversed', 'key-clawback-01', null]);
  check('replay naming a different bounty -> 23505', r.error?.code === '23505', r.error ?? r.rows);
  r = await asService(db, ADJ_OLD_STYLE, [ADMIN, HELPER, 5, 'old caller', 'key-oldstyle-01']);
  check('7-argument named call (current admin-withdrawals) still works', !r.error && r.rows[0].replayed === false, r.error);

  // Notes
  const orig = (await db.query(`SELECT id, reason FROM admin_action_log WHERE action_type = 'manual_balance_adjustment' ORDER BY created_at LIMIT 1`)).rows[0];
  r = await asAdmin(db, `SELECT public.admin_add_action_log_note($1, $2) AS id`, [orig.id, 'Run by the owner from the SQL editor, not by this account.']);
  const noteId = r.rows?.[0]?.id;
  const note = noteId && (await db.query(`SELECT * FROM admin_action_log WHERE id = $1`, [noteId])).rows[0];
  check('note: admin appends a correction_note row pointing at the original',
    !r.error && note && note.action_type === 'correction_note' && note.corrects_action_id === orig.id &&
      note.admin_user_id === ADMIN && note.target_bounty_id === BOUNTY, r.error ?? note);
  const origAfter = (await db.query(`SELECT reason FROM admin_action_log WHERE id = $1`, [orig.id])).rows[0];
  check('note: original row unchanged', origAfter.reason === orig.reason);
  r = await asAdmin(db, `SELECT public.admin_add_action_log_note($1, $2) AS id`, [orig.id, 'Run by the owner from the SQL editor, not by this account.']);
  check('note: same text again returns the same note (idempotent)', !r.error && r.rows[0].id === noteId, r.error ?? r.rows);
  r = await asAdmin(db, `SELECT public.admin_add_action_log_note($1, $2) AS id`, [noteId, 'note on a note']);
  check('note: cannot annotate a note (22023)', r.error?.code === '22023', r.error ?? r);
  r = await asAdmin(db, `SELECT public.admin_add_action_log_note($1, $2) AS id`, [orig.id, '   ']);
  check('note: empty note refused (22023)', r.error?.code === '22023', r.error ?? r);
  r = await asUser(db, `SELECT public.admin_add_action_log_note($1, $2) AS id`, [orig.id, 'forged']);
  check('note: non-admin -> 42501', r.error?.code === '42501', r.error ?? r);
  r = await asAnon(db, `SELECT public.admin_add_action_log_note($1, $2) AS id`, [orig.id, 'forged']);
  check('note: anon -> 42501', r.error?.code === '42501', r.error ?? r);
  r = await asService(db, `UPDATE admin_action_log SET reason = 'edited' WHERE id = $1`, [orig.id]);
  check('note: the log is still append-only (UPDATE refused)', !!r.error, r.error ?? r);
  r = await asService(db, `INSERT INTO admin_action_log (admin_user_id, action_type, target_user_id, reason, result)
                           VALUES ($1, 'correction_note', $1, 'dangling', 'success')`, [ADMIN]);
  check('note: a correction_note without a target is refused by the CHECK', r.error?.code === '23514', r.error ?? r);

  // Grants on new/replaced functions
  const acl = (await db.query(`SELECT p.proname, pg_get_function_identity_arguments(p.oid) args,
      has_function_privilege('anon', p.oid, 'EXECUTE') anon_x,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') auth_x,
      has_function_privilege('service_role', p.oid, 'EXECUTE') svc_x
    FROM pg_proc p WHERE p.proname IN ('admin_apply_balance_adjustment', 'admin_add_action_log_note')`)).rows;
  const adj = acl.filter((a) => a.proname === 'admin_apply_balance_adjustment');
  const noteAcl = acl.find((a) => a.proname === 'admin_add_action_log_note');
  check('grants: one adjustment function, service_role only',
    adj.length === 1 && !adj[0].anon_x && !adj[0].auth_x && adj[0].svc_x, acl);
  check('grants: note RPC authenticated, not anon', noteAcl && !noteAcl.anon_x && noteAcl.auth_x, noteAcl);

  // ── Rollback ──
  for (const f of DOWN) await db.exec(read(f));
  const fns = (await db.query(`SELECT pg_get_function_identity_arguments(oid) a FROM pg_proc WHERE proname = 'admin_apply_balance_adjustment'`)).rows;
  const cols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'admin_bounty_financial_state' AND column_name LIKE 'adjustment%'`)).rows;
  const note2 = (await db.query(`SELECT count(*)::int n FROM pg_proc WHERE proname = 'admin_add_action_log_note'`)).rows[0].n;
  r = await asAdmin(db, `SELECT id FROM public.admin_action_log`);
  check('rollback: 7-arg function back, view columns gone, note RPC gone, SELECT grant gone',
    fns.length === 1 && !fns[0].a.includes('p_bounty_id') && cols.length === 0 && note2 === 0 && r.error?.code === '42501',
    { fns, cols, note2, read: r.error ?? r.rows });
  r = await asService(db, ADJ_OLD_STYLE, [ADMIN, HELPER, 1, 'after rollback', 'key-after-rb-01']);
  check('rollback: restored function works', !r.error, r.error);

  await db.close();
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
