/* scripts/verify-poster-soft-delete-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261211170000_bounty_soft_delete_guard.sql
 *   supabase/migrations/20261211170100_bounty_delete_closes_offers.sql
 * and their rollbacks in supabase/rollbacks/{production,staging}/.
 *
 * Runs the shipped SQL against the real lifecycle guard (20261001130000), the
 * held-money rule fn_bounty_unsettled_escrow_reason (20261012120100) and the
 * poster-name helper (20261128200000). is_admin() is a stub that reads the
 * JWT's app_metadata.role.
 *
 * Checks:
 *   - both migrations apply twice;
 *   - a client DELETE is refused with 23503 (what shipped builds answer with
 *     status = 'deleted'); a service-role session can still delete;
 *   - a poster's soft delete stamps deleted_at, closes pending offers as
 *     'poster_deleted' and queues one notice per helper;
 *   - deleting is refused (55000) while money is held: wallet escrow, v2
 *     captured, v3 authorized; a v2 refund_pending is allowed;
 *   - deleted is final for the poster (42501); an admin may restore it, which
 *     clears deleted_at; clients cannot write deleted_at;
 *   - rollback: refused while 'poster_deleted' rows exist, works after the
 *     documented relabel, restores the CHECK (with system_hunter_cancelled),
 *     drops the triggers, functions and column, and the migrations re-apply;
 *   - the staging rollback files equal the production ones.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-poster-soft-delete-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (f) => fs.readFileSync(`${REPO}/supabase/${f}`, 'utf8');
const between = (text, start, end) => {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error(`slice not found: ${start} .. ${end}`);
  return text.slice(a, b);
};

const GUARD_MIG = read('migrations/20261211170000_bounty_soft_delete_guard.sql');
const OFFERS_MIG = read('migrations/20261211170100_bounty_delete_closes_offers.sql');
const GUARD_DOWN = read('rollbacks/production/20261211170000_bounty_soft_delete_guard.down.sql');
const OFFERS_DOWN = read('rollbacks/production/20261211170100_bounty_delete_closes_offers.down.sql');
const LIFECYCLE = read('migrations/20261001130000_trust_spine_review_fixes.sql');
const LIFECYCLE_TRIGGER = read('migrations/20261001120100_bounty_lifecycle_guard_and_refund_gate.sql');
const HOLD = read('migrations/20261012120100_admin_financial_action_guards.sql');
const NOTIFY = read('migrations/20261128200000_notify_offers_not_chosen.sql');

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = id(1); // poster
const H1 = id(2); // helper with a pending offer
const H2 = id(3); // second helper with a pending offer
const ADMIN = id(9);

const db = await PGlite.create();

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

/** One statement as an API role with these JWT claims. Errors are returned, not thrown. */
async function as(role, claims, sql, params = []) {
  try {
    return await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${role}`);
      await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims ?? {})]);
      const r = await tx.query(sql, params);
      return { rows: r.rows };
    });
  } catch (err) {
    return { error: String(err.message ?? err), code: err.code };
  }
}
const user = (uid) => ({ sub: uid, role: 'authenticated' });
const admin = { sub: ADMIN, role: 'authenticated', app_metadata: { role: 'admin' } };
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
/** Runs a script; on error, ends the aborted transaction (as an operator's psql session would) and returns it. */
const tryExec = async (sql) => {
  try {
    await db.exec(sql);
    return { ok: true };
  } catch (err) {
    await db.exec('ROLLBACK').catch(() => undefined);
    return { error: String(err.message ?? err), code: err.code };
  }
};

// ─── Supabase-ish base ──────────────────────────────────────────────────────
await db.exec(`
CREATE SCHEMA auth;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(auth.jwt() ->> 'sub', '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT auth.jwt() ->> 'role' $$;
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;

-- Stub: the real is_admin() also checks the profile record and MFA.
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin' $$;

CREATE TYPE public.bounty_status_enum AS ENUM
  ('open', 'in_progress', 'cancellation_requested', 'completed', 'cancelled', 'archived', 'deleted');
CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, username text, balance numeric DEFAULT 0,
  is_internal boolean DEFAULT false, account_status text DEFAULT 'active'
);
CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, poster_id uuid, user_id uuid, title text,
  accepted_by uuid, accepted_request_id uuid, status public.bounty_status_enum NOT NULL, amount numeric,
  is_for_honor boolean DEFAULT false, funding_mode text NOT NULL DEFAULT 'at_post',
  payment_architecture_version smallint NOT NULL DEFAULT 1, is_test boolean DEFAULT false,
  completed_at timestamptz, updated_at timestamptz DEFAULT now(),
  CONSTRAINT bounties_open_implies_unassigned CHECK (status <> 'open' OR accepted_by IS NULL)
);
CREATE TABLE public.bounty_requests (
  id uuid PRIMARY KEY, bounty_id uuid NOT NULL, hunter_id uuid, poster_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending', rejection_source text,
  accepted_at timestamptz, rejected_at timestamptz,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
  CONSTRAINT unique_bounty_hunter UNIQUE (bounty_id, hunter_id),
  -- main's current list (20261210130000)
  CONSTRAINT bounty_requests_rejection_source_check CHECK (rejection_source IS NULL OR rejection_source IN (
    'poster', 'system_expiry', 'system_bounty_closed', 'system_poster_absent', 'system_hunter_cancelled'))
);
CREATE TABLE public.bounty_cancellations (
  id uuid PRIMARY KEY, bounty_id uuid NOT NULL, requester_id uuid NOT NULL,
  requester_type text NOT NULL, reason text NOT NULL, status text NOT NULL DEFAULT 'pending',
  responder_id uuid, created_at timestamptz DEFAULT now(), resolved_at timestamptz
);
CREATE TABLE public.bounty_disputes (id serial PRIMARY KEY, bounty_id uuid, status text NOT NULL DEFAULT 'open');
CREATE TABLE public.bounty_owner_refund_claims (bounty_id uuid PRIMARY KEY, claimed_by uuid NOT NULL, claimed_at timestamptz DEFAULT now());
CREATE TABLE public.completion_submissions (id serial PRIMARY KEY, bounty_id uuid NOT NULL);
CREATE TABLE public.wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, bounty_id uuid, type text NOT NULL,
  amount numeric NOT NULL, description text, status text NOT NULL, metadata jsonb, created_at timestamptz DEFAULT now()
);
CREATE TABLE public.bounty_payments (bounty_id uuid, status text, stripe_charge_id text, created_at timestamptz DEFAULT now());
CREATE TABLE public.bounty_v3_funding (
  bounty_id uuid, state text, last_error_code text, captured_at timestamptz, stripe_charge_id text
);
CREATE TABLE public.notifications_outbox (
  id serial PRIMARY KEY, recipients jsonb, title text, body text, data jsonb, bounty_id text
);
`);

// Real functions from git.
await db.exec(between(LIFECYCLE, 'CREATE OR REPLACE FUNCTION public.fn_bounties_guard_lifecycle()', 'CREATE OR REPLACE FUNCTION public.fn_owner_refund_block_reason'));
await db.exec(between(LIFECYCLE_TRIGGER, 'DROP TRIGGER IF EXISTS trg_bounties_guard_lifecycle', 'CREATE OR REPLACE FUNCTION public.fn_owner_refund_block_reason'));
await db.exec(between(HOLD, 'CREATE OR REPLACE FUNCTION public.fn_bounty_unsettled_escrow_reason(p_bounty_id uuid)', 'REVOKE ALL ON FUNCTION public.fn_bounty_unsettled_escrow_reason(uuid) FROM PUBLIC;'));
await db.exec(between(NOTIFY, 'CREATE OR REPLACE FUNCTION public.fn_job_poster_first_name(p_bounty_id uuid)', 'COMMENT ON FUNCTION public.fn_job_poster_first_name(uuid)'));

// ─── Fixtures ───────────────────────────────────────────────────────────────
const B = (n) => id(100 + n);
async function job(n, { status = 'open', title = 'Paint the fence', amount = 40 } = {}) {
  await db.query(
    `INSERT INTO public.bounties (id, poster_id, user_id, title, status, amount) VALUES ($1, $2, $2, $3, $4, $5)`,
    [B(n), P, title, status, amount],
  );
}
async function offer(n, hunter, status = 'pending') {
  await db.query(
    `INSERT INTO public.bounty_requests (id, bounty_id, hunter_id, poster_id, status) VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
    [B(n), hunter, P, status],
  );
}
const softDelete = (uid, n, claims) =>
  as('authenticated', claims ?? user(uid), `UPDATE public.bounties SET status = 'deleted' WHERE id = $1 RETURNING status`, [B(n)]);

await db.query(`INSERT INTO public.profiles (id, username) VALUES ($1, 'Lee Poster'), ($2, 'Ray'), ($3, 'Sam')`, [P, H1, H2]);
await job(1);                                 // soft delete with two pending offers
await offer(1, H1); await offer(1, H2);
await job(2);                                 // wallet escrow held
await db.query(`INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status) VALUES ($1, $2, 'escrow', -40, 'completed')`, [P, B(2)]);
await job(3);                                 // v2 captured
await db.query(`INSERT INTO public.bounty_payments (bounty_id, status, stripe_charge_id) VALUES ($1, 'captured', 'ch_1')`, [B(3)]);
await job(4);                                 // v2 refund already accepted by Stripe
await db.query(`INSERT INTO public.bounty_payments (bounty_id, status, stripe_charge_id) VALUES ($1, 'refund_pending', 'ch_2')`, [B(4)]);
await job(5);                                 // v3 authorization held
await db.query(`INSERT INTO public.bounty_v3_funding (bounty_id, state) VALUES ($1, 'authorized')`, [B(5)]);
await job(6);                                 // client DELETE target
await job(7);                                 // service-role DELETE target
await job(8);                                 // deleted then admin-restored

// ─── Migrations ─────────────────────────────────────────────────────────────
console.log('migrations');
await db.exec(GUARD_MIG); await db.exec(GUARD_MIG);
await db.exec(OFFERS_MIG); await db.exec(OFFERS_MIG);
check('both migrations apply twice', true);

console.log('client DELETE');
const del = await as('authenticated', user(P), `DELETE FROM public.bounties WHERE id = $1`, [B(6)]);
check('a client DELETE is refused with 23503 (shipped builds then soft-delete)', del.code === '23503', del);
check('the row is kept', (await one(`SELECT count(*)::int AS n FROM public.bounties WHERE id = $1`, [B(6)])).n === 1);
await db.query(`DELETE FROM public.bounties WHERE id = $1`, [B(7)]);
check('a service-role / postgres session can still delete', (await one(`SELECT count(*)::int AS n FROM public.bounties WHERE id = $1`, [B(7)])).n === 0);

console.log('soft delete');
const sd = await softDelete(P, 1);
check('the poster can soft-delete an open job', !sd.error && sd.rows?.[0]?.status === 'deleted', sd);
const row1 = await one(`SELECT deleted_at FROM public.bounties WHERE id = $1`, [B(1)]);
check('deleted_at is stamped', row1.deleted_at !== null, row1);
const offers1 = (await db.query(`SELECT status, rejection_source FROM public.bounty_requests WHERE bounty_id = $1`, [B(1)])).rows;
check('pending offers are closed as poster_deleted', offers1.length === 2 && offers1.every((o) => o.status === 'rejected' && o.rejection_source === 'poster_deleted'), offers1);
const notes = (await db.query(`SELECT recipients, body, data FROM public.notifications_outbox WHERE bounty_id = $1`, [B(1)])).rows;
check('one notice per helper, saying nothing was charged', notes.length === 2 && notes.every((n) => /Nothing was charged/.test(n.body) && n.data.reason === 'poster_deleted'), notes);

console.log('held money');
for (const [n, label] of [[2, 'wallet escrow'], [3, 'v2 captured'], [5, 'v3 authorized']]) {
  const r = await softDelete(P, n);
  check(`refused while money is held (${label}) with 55000`, r.code === '55000' && /bounty_delete_blocked_money_held/.test(r.error ?? ''), r);
}
const refundPending = await softDelete(P, 4);
check('allowed once Stripe accepted the refund (refund_pending)', !refundPending.error, refundPending);
const adminHeld = await softDelete(ADMIN, 2, admin);
check('the money rule also binds an admin', adminHeld.code === '55000', adminHeld);

console.log('deleted is final');
await softDelete(P, 8);
const reopen = await as('authenticated', user(P), `UPDATE public.bounties SET status = 'open' WHERE id = $1`, [B(8)]);
check('the poster cannot reopen a deleted job (42501)', reopen.code === '42501' && /bounty_deleted_is_final/.test(reopen.error ?? ''), reopen);
const stamp = await as('authenticated', user(P), `UPDATE public.bounties SET deleted_at = NULL, title = 'Renamed' WHERE id = $1`, [B(8)]);
const after = await one(`SELECT deleted_at, title FROM public.bounties WHERE id = $1`, [B(8)]);
check('a client cannot clear deleted_at', !stamp.error && after.deleted_at !== null, { stamp, after });
const restore = await as('authenticated', admin, `UPDATE public.bounties SET status = 'open' WHERE id = $1`, [B(8)]);
const restored = await one(`SELECT status, deleted_at FROM public.bounties WHERE id = $1`, [B(8)]);
check('an admin can restore it, which clears deleted_at', !restore.error && restored.status === 'open' && restored.deleted_at === null, { restore, restored });

// ─── Rollback ───────────────────────────────────────────────────────────────
console.log('rollback');
check('staging rollback files equal production',
  read('rollbacks/staging/20261211170000_bounty_soft_delete_guard.down.sql') === GUARD_DOWN &&
  read('rollbacks/staging/20261211170100_bounty_delete_closes_offers.down.sql') === OFFERS_DOWN);
check('170100 rollback runs', (await tryExec(OFFERS_DOWN)).ok);
const blocked = await tryExec(GUARD_DOWN);
check('170000 rollback refuses while poster_deleted rows exist (and changes nothing)', !!blocked.error && /rejection_source_check/.test(blocked.error), blocked);
check('...the failed rollback left the guard in place',
  (await one(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'trg_bounties_soft_delete'`)).n === 1);
await db.exec(`UPDATE public.bounty_requests SET rejection_source = 'system_bounty_closed' WHERE rejection_source = 'poster_deleted'`);
const down = await tryExec(GUARD_DOWN);
check('170000 rollback runs after the documented relabel', down.ok, down);
const leftovers = await one(`
  SELECT
    (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('trg_bounties_soft_delete','trg_bounties_a_keep_row_on_delete','trg_bounties_a_close_offers_on_poster_delete')) AS triggers,
    (SELECT count(*)::int FROM pg_proc WHERE proname IN ('fn_bounties_soft_delete','fn_bounties_keep_row_on_delete','fn_close_offers_on_poster_delete')) AS functions,
    (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'bounties' AND column_name = 'deleted_at') AS columns`);
check('triggers, functions and deleted_at are gone', leftovers.triggers === 0 && leftovers.functions === 0 && leftovers.columns === 0, leftovers);
const hunterCancelled = await tryExec(`UPDATE public.bounty_requests SET rejection_source = 'system_hunter_cancelled' WHERE bounty_id = '${B(1)}'`);
const posterDeleted = await tryExec(`UPDATE public.bounty_requests SET rejection_source = 'poster_deleted' WHERE bounty_id = '${B(1)}'`);
check('restored CHECK keeps system_hunter_cancelled and refuses poster_deleted', hunterCancelled.ok && !!posterDeleted.error, { hunterCancelled, posterDeleted });
const delAgain = await as('authenticated', user(P), `DELETE FROM public.bounties WHERE id = $1`, [B(6)]);
check('after rollback a client can hard-delete an open job again (pre-#1124 behaviour)', !delAgain.error, delAgain);
await db.exec(GUARD_MIG); await db.exec(OFFERS_MIG);
check('the migrations re-apply after the rollback', true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
