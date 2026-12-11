/* scripts/verify-reopen-after-hunter-cancellation-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261210130000_reopen_bounty_after_hunter_cancellation.sql
 *
 * Runs the shipped SQL against the real lifecycle guard (20261001130000), the
 * reopen trigger (20260911000000), the escrow-hold rule (20261012120100), the
 * event ledger (20260828130000), the hire RPC (20260823120000) with its escrow
 * step (20261013140000) and apply_escrow (20261203120000).
 *
 * Checks:
 *   - baseline: the poster can't put a hired bounty back to open by direct write;
 *   - only the poster, only a pending hunter-filed request, only v1 wallet
 *     escrow still held, and not with a dispute, a refund claim or submitted work;
 *   - a reopen: bounty open and unassigned, request answered with nothing
 *     refunded, the hunter's application closed, escrow untouched, one ledger
 *     row and one notice for the hunter;
 *   - afterwards it is an ordinary open bounty: a second answer is refused, the
 *     poster can cancel it by direct write, and a new hire reuses the escrow
 *     (no second debit) for at_post and at_accept alike;
 *   - anon can't call it; the outcomes view names the closed application;
 *   - the migration applies twice and the rollback restores the CHECK.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-reopen-after-hunter-cancellation-pglite.mjs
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

const MIGRATION = read('migrations/20261210130000_reopen_bounty_after_hunter_cancellation.sql');
const ROLLBACK = read('rollbacks/production/20261210130000_reopen_bounty_after_hunter_cancellation.down.sql');
const GUARD = read('migrations/20261001130000_trust_spine_review_fixes.sql');
const GUARD_TRIGGER = read('migrations/20261001120100_bounty_lifecycle_guard_and_refund_gate.sql');
const INTEGRITY = read('migrations/20260911000000_marketplace_state_integrity.sql');
const HOLD = read('migrations/20261012120100_admin_financial_action_guards.sql');
const LEDGER = read('migrations/20260828130000_bounty_events_command_center.sql');
const ACCEPT = read('migrations/20260823120000_deferred_bounty_funding_pay_at_accept.sql');
const RESERVE = read('migrations/20261013140000_owner_refund_acceptance_race.sql');
const WALLET = read('migrations/20261203120000_wallet_two_balances.sql');
const NOTIFY = read('migrations/20261128200000_notify_offers_not_chosen.sql');

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = id(1); // poster
const H = id(2); // hired hunter who asked to cancel
const S = id(3); // stranger
const N = id(4); // new applicant after the reopen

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
    return { error: String(err.message ?? err) };
  }
}
const user = (uid) => ({ sub: uid, role: 'authenticated' });
const reopen = (uid, cancellation, message = null) =>
  as('authenticated', user(uid), 'SELECT * FROM public.reopen_bounty_after_hunter_cancellation($1, $2)', [cancellation, message]);
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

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
  CONSTRAINT bounty_requests_rejection_source_check CHECK (rejection_source IS NULL OR rejection_source IN (
    'poster', 'system_expiry', 'system_bounty_closed', 'system_poster_absent'))
);
CREATE UNIQUE INDEX bounty_requests_one_accepted_per_bounty ON public.bounty_requests (bounty_id) WHERE status = 'accepted';
CREATE TABLE public.bounty_cancellations (
  id uuid PRIMARY KEY, bounty_id uuid NOT NULL, requester_id uuid NOT NULL,
  requester_type text NOT NULL, reason text NOT NULL, status text NOT NULL DEFAULT 'pending',
  responder_id uuid, response_message text, refund_amount numeric, refund_percentage numeric,
  created_at timestamptz DEFAULT now(), updated_at timestamptz, resolved_at timestamptz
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
CREATE TABLE public.bounty_moderation (bounty_id uuid, state text);
CREATE TABLE public.notifications_outbox (
  id serial PRIMARY KEY, recipients jsonb, title text, body text, data jsonb, bounty_id text
);
CREATE FUNCTION public.assert_account_active(uuid) RETURNS void LANGUAGE sql AS $$ SELECT $$;
-- apply_escrow's fresh-debit path. A reused escrow must never reach it.
CREATE FUNCTION public.wallet_debit_spend(uuid, uuid, numeric) RETURNS numeric LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'second_escrow_debit'; END $$;
`);

// Real functions from git.
await db.exec(between(LEDGER, 'CREATE TABLE IF NOT EXISTS public.bounty_events', '-- ============================================================================\n-- 2. THE ONLY WRITER'));
await db.exec(between(LEDGER, 'CREATE OR REPLACE FUNCTION public.record_bounty_event(', '-- ============================================================================\n-- 3. PRODUCERS'));
await db.exec(between(GUARD, 'CREATE OR REPLACE FUNCTION public.fn_bounties_guard_lifecycle()', 'CREATE OR REPLACE FUNCTION public.fn_owner_refund_block_reason'));
await db.exec(between(GUARD_TRIGGER, 'DROP TRIGGER IF EXISTS trg_bounties_guard_lifecycle', 'CREATE OR REPLACE FUNCTION public.fn_owner_refund_block_reason'));
await db.exec(between(INTEGRITY, 'CREATE OR REPLACE FUNCTION public.fn_bounties_clear_worker_when_reopened()', 'REVOKE ALL ON FUNCTION public.fn_bounties_clear_worker_when_reopened() FROM PUBLIC;'));
await db.exec(between(INTEGRITY, 'DROP TRIGGER IF EXISTS trg_bounties_clear_worker_when_reopened', 'COMMENT ON FUNCTION public.fn_bounties_clear_worker_when_reopened()'));
await db.exec(between(HOLD, 'CREATE OR REPLACE FUNCTION public.fn_bounty_unsettled_escrow_reason(p_bounty_id uuid)', 'REVOKE ALL ON FUNCTION public.fn_bounty_unsettled_escrow_reason(uuid) FROM PUBLIC;'));
await db.exec(between(NOTIFY, 'CREATE OR REPLACE FUNCTION public.fn_job_poster_first_name(p_bounty_id uuid)', 'COMMENT ON FUNCTION public.fn_job_poster_first_name(uuid)'));
await db.exec(between(WALLET, 'CREATE OR REPLACE FUNCTION public.apply_escrow(', 'CREATE OR REPLACE FUNCTION public.fn_reserve_bounty_escrow()'));
await db.exec(between(RESERVE, 'CREATE OR REPLACE FUNCTION public.fn_reserve_escrow_for_acceptance(p_bounty public.bounties)', 'REVOKE ALL ON FUNCTION public.fn_reserve_escrow_for_acceptance(public.bounties) FROM PUBLIC;'));
await db.exec(between(ACCEPT, 'CREATE OR REPLACE FUNCTION public.fn_accept_bounty_request(p_request_id text)', '-- --- accept_bounty_request(uuid)'));

// ─── Fixtures: one hired bounty per case ───────────────────────────────────
// B(n): bounty, R(n): the hunter's accepted application, C(n): pending request.
const B = (n) => id(100 + n), R = (n) => id(200 + n), C = (n) => id(300 + n);
async function hired(n, { amount = 40, version = 1, funding = 'at_post', escrow = true, requester = 'hunter' } = {}) {
  await db.query(
    `INSERT INTO public.bounties (id, poster_id, user_id, title, accepted_by, accepted_request_id, status, amount,
                                  funding_mode, payment_architecture_version)
     VALUES ($1, $2, $2, 'Paint the fence', $3, $4, 'cancellation_requested', $5, $6, $7)`,
    [B(n), P, H, R(n), amount, funding, version],
  );
  await db.query(
    `INSERT INTO public.bounty_requests (id, bounty_id, hunter_id, poster_id, status, accepted_at)
     VALUES ($1, $2, $3, $4, 'accepted', now())`,
    [R(n), B(n), H, P],
  );
  if (escrow) {
    await db.query(
      `INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status) VALUES ($1, $2, 'escrow', $3, 'completed')`,
      [P, B(n), -amount],
    );
  }
  await db.query(
    `INSERT INTO public.bounty_cancellations (id, bounty_id, requester_id, requester_type, reason, refund_percentage)
     VALUES ($1, $2, $3, $4, 'Family emergency', 100)`,
    [C(n), B(n), requester === 'hunter' ? H : P, requester],
  );
}

await db.query(`INSERT INTO public.profiles (id, username) VALUES ($1, 'Lee Poster'), ($2, 'Ray'), ($3, 'Sam'), ($4, 'Cam')`, [P, H, S, N]);
await hired(1);                                   // reopens
await hired(2, { version: 2 });                   // card
await hired(3);                                   // open dispute
await hired(4);                                   // refund claimed
await hired(5);                                   // work submitted
await hired(6);                                   // escrow already refunded
await hired(7, { requester: 'poster' });          // legacy poster-filed request
await hired(8, { funding: 'at_accept' });         // reopens, then re-hired
await db.query(`INSERT INTO public.bounty_disputes (bounty_id, status) VALUES ($1, 'under_review')`, [B(3)]);
await db.query(`INSERT INTO public.bounty_owner_refund_claims (bounty_id, claimed_by) VALUES ($1, $2)`, [B(4), P]);
await db.query(`INSERT INTO public.completion_submissions (bounty_id) VALUES ($1)`, [B(5)]);
await db.query(`INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status) VALUES ($1, $2, 'refund', 40, 'completed')`, [P, B(6)]);

// ─── Baseline ───────────────────────────────────────────────────────────────
console.log('baseline');
const direct = await as('authenticated', user(P), `UPDATE public.bounties SET status = 'open' WHERE id = $1`, [B(1)]);
check('the poster cannot reopen a hired bounty by direct write', /bounty_assignment_is_server_managed|bounty_status_transition_not_allowed/.test(direct.error ?? ''), direct);

// ─── Migration ──────────────────────────────────────────────────────────────
await db.exec(MIGRATION);
await db.exec(MIGRATION);
check('the migration applies twice', true);

console.log('refusals');
const refused = async (name, uid, c, pattern) => {
  const r = await reopen(uid, c);
  check(name, pattern.test(r.error ?? ''), r);
};
await refused('a stranger', S, C(1), /only the poster/);
await refused('the hunter', H, C(1), /only the poster/);
await refused('no caller', null, C(1), /authentication required/);
await refused('a card-paid bounty', P, C(2), /reopen_not_supported_for_card_payment/);
await refused('an open dispute', P, C(3), /reopen_blocked_by_open_dispute/);
await refused('a refund already claimed', P, C(4), /reopen_blocked_refund_in_progress/);
await refused('work already submitted', P, C(5), /reopen_blocked_work_submitted/);
await refused('escrow already refunded', P, C(6), /reopen_requires_held_escrow/);
await refused('a poster-filed request', P, C(7), /reopen_requires_hunter_cancellation/);
const anon = await as('anon', {}, 'SELECT * FROM public.reopen_bounty_after_hunter_cancellation($1, NULL)', [C(1)]);
check('anon cannot call it', /permission denied/.test(anon.error ?? ''), anon);
const untouched = await one(`SELECT status, accepted_by FROM public.bounties WHERE id = $1`, [B(2)]);
check('a refusal changes nothing', untouched.status === 'cancellation_requested' && untouched.accepted_by === H, untouched);

console.log('reopen');
const escrowBefore = await one(`SELECT count(*)::int AS n, sum(amount) AS total FROM public.wallet_transactions WHERE bounty_id = $1`, [B(1)]);
const ok = await reopen(P, C(1), '  Thanks, hope all is well  ');
check('the poster reopens', !ok.error && ok.rows.length === 1, ok);
const b1 = await one(`SELECT status, accepted_by, accepted_request_id FROM public.bounties WHERE id = $1`, [B(1)]);
check('the bounty is open and unassigned', b1.status === 'open' && b1.accepted_by === null && b1.accepted_request_id === null, b1);
const c1 = await one(`SELECT status, responder_id, response_message, refund_amount::float AS refund, resolved_at FROM public.bounty_cancellations WHERE id = $1`, [C(1)]);
check('the request is accepted with nothing refunded', c1.status === 'accepted' && c1.responder_id === P && c1.refund === 0 && c1.resolved_at !== null, c1);
check('the message is trimmed', c1.response_message === 'Thanks, hope all is well', c1);
const r1 = await one(`SELECT status, rejection_source, rejected_at FROM public.bounty_requests WHERE id = $1`, [R(1)]);
check("the hunter's application is closed as system_hunter_cancelled", r1.status === 'rejected' && r1.rejection_source === 'system_hunter_cancelled' && r1.rejected_at !== null, r1);
const escrowAfter = await one(`SELECT count(*)::int AS n, sum(amount) AS total FROM public.wallet_transactions WHERE bounty_id = $1`, [B(1)]);
check('the escrow is untouched', JSON.stringify(escrowAfter) === JSON.stringify(escrowBefore), { escrowBefore, escrowAfter });
const hold = await one(`SELECT public.fn_bounty_unsettled_escrow_reason($1) AS r`, [B(1)]);
check('the escrow still reads as held', hold.r === 'wallet_escrow_held', hold);
const ev = await one(`SELECT event_type, actor_id, metadata FROM public.bounty_events WHERE bounty_id = $1`, [B(1)]);
check('one bounty.reopened ledger row', ev?.event_type === 'bounty.reopened' && ev.actor_id === P && ev.metadata.previous_hunter_id === H, ev);
const note = await one(`SELECT recipients, body, data FROM public.notifications_outbox WHERE bounty_id = $1`, [B(1)]);
check('the hunter is told', note?.recipients?.[0] === H && note.data.type === 'cancellation_accepted' && /^Lee accepted your cancellation for 'Paint the fence'/.test(note.body), note);
const view = await one(`SELECT outcome, outcome_by FROM public.bounty_request_outcomes WHERE request_id = $1`, [R(1)]);
check('the outcomes view says hunter_cancelled, not a poster decision', view.outcome === 'hunter_cancelled' && view.outcome_by === 'system', view);

console.log('afterwards');
await refused('a second answer', P, C(1), /cancellation_not_pending/);
const cancelled = await as('authenticated', user(P), `UPDATE public.bounties SET status = 'cancelled' WHERE id = $1`, [B(1)]);
check('the poster can cancel it like any open bounty', !cancelled.error, cancelled);

const ok8 = await reopen(P, C(8));
check('an at_accept bounty reopens', !ok8.error, ok8);
await db.query(`INSERT INTO public.bounty_requests (id, bounty_id, hunter_id, poster_id) VALUES ($1, $2, $3, $4)`, [id(900), B(8), N, P]);
const again = await as('authenticated', user(P), 'SELECT * FROM public.fn_accept_bounty_request($1)', [id(900)]);
check('a new hire succeeds without a second debit', !again.error, again);
const b8 = await one(`SELECT status, accepted_by FROM public.bounties WHERE id = $1`, [B(8)]);
const escrows8 = await one(`SELECT count(*)::int AS n FROM public.wallet_transactions WHERE bounty_id = $1 AND type = 'escrow'`, [B(8)]);
check('the new hunter is on the job with the same escrow', b8.status === 'in_progress' && b8.accepted_by === N && escrows8.n === 1, { b8, escrows8 });
const rejoin = await as('authenticated', user(H), `INSERT INTO public.bounty_requests (id, bounty_id, hunter_id, poster_id) VALUES ($1, $2, $3, $4)`, [id(901), B(1), H, P]);
check('the departed hunter cannot apply again (one row per hunter per bounty)', /unique_bounty_hunter/.test(rejoin.error ?? ''), rejoin);

console.log('rollback');
await db.exec(`UPDATE public.bounty_requests SET rejection_source = 'system_bounty_closed' WHERE rejection_source = 'system_hunter_cancelled'`);
await db.exec(ROLLBACK);
const gone = await one(`SELECT to_regprocedure('public.reopen_bounty_after_hunter_cancellation(uuid, text)') AS f`);
check('the rollback drops the function', gone.f === null, gone);
const back = await as('postgres', {}, `UPDATE public.bounty_requests SET rejection_source = 'system_hunter_cancelled' WHERE id = $1`, [R(1)]);
check('the rollback restores the CHECK', /rejection_source_check/.test(back.error ?? ''), back);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
