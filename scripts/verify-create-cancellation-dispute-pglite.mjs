/* scripts/verify-create-cancellation-dispute-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261204140000_create_cancellation_dispute.sql
 *
 * bounty_disputes runs with its real policies, grants and guard trigger from
 * 20261001120000_dispute_authorization_lockdown.sql, the bounty_cancellations
 * read policy from 20260715i, and both fn_open_dispute_hold overloads and
 * their grants from the 2026-07 migrations, so the shipped SQL is what runs.
 *
 * Checks:
 *   - baseline: a participant's DELETE of a dispute is refused (why the old
 *     client-side rollback never ran);
 *   - the RPC opens the dispute for a participant, with the same refusals as a
 *     direct insert (initiator must be the caller, stranger, bounty state);
 *   - a hold failure leaves no dispute behind;
 *   - anon cannot call it; it is SECURITY INVOKER;
 *   - the migration applies twice and the rollback removes it.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-create-cancellation-dispute-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (f) => fs.readFileSync(`${REPO}/supabase/migrations/${f}`, 'utf8');
const between = (text, start, end) => {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error(`slice not found: ${start} .. ${end}`);
  return text.slice(a, b);
};

const MIGRATION = read('20261204140000_create_cancellation_dispute.sql');
const LOCKDOWN = read('20261001120000_dispute_authorization_lockdown.sql');
const SYNC = read('20260715i_sync_rls_policies_across_environments.sql');
const HOLDS = read('20260717023600_add_missing_dispute_and_refund_rpcs.sql');
const ROLLBACK = MIGRATION.slice(MIGRATION.indexOf('-- Rollback:'))
  .split('\n')
  .filter((l) => /^--\s+DROP /.test(l))
  .map((l) => l.replace(/^--\s+/, ''))
  .join('\n');

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = id(1); // poster
const H = id(2); // accepted hunter, asked to cancel
const S = id(3); // stranger
const B1 = id(101); // hunter working, cancellation requested
const B2 = id(102); // open, nobody hired
const C1 = id(201); // pending request on B1
const C2 = id(202); // request on B2 (no hunter: no dispute allowed)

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
const open = (uid, cancellation, initiator, reason = 'The work was done as agreed.') =>
  as('authenticated', user(uid), 'SELECT * FROM public.create_cancellation_dispute($1, $2, $3)', [cancellation, initiator, reason]);
const disputeCount = async () => (await db.query(`SELECT count(*)::int AS n FROM public.bounty_disputes`)).rows[0].n;

// ─── Supabase-ish base ──────────────────────────────────────────────────────
await db.exec(`
CREATE SCHEMA auth;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(auth.jwt() ->> 'sub', '')::uuid $$;
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated, service_role;
-- Supabase: new public functions and tables are granted straight to the API roles.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;

CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, poster_id uuid, user_id uuid, accepted_by uuid,
  status text NOT NULL, amount numeric
);
CREATE TABLE public.bounty_cancellations (
  id uuid PRIMARY KEY, bounty_id uuid NOT NULL REFERENCES public.bounties(id),
  requester_id uuid NOT NULL, requester_type text NOT NULL, reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending', responder_id uuid
);
ALTER TABLE public.bounty_cancellations ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.bounty_disputes (
  id serial PRIMARY KEY,
  cancellation_id uuid REFERENCES public.bounty_cancellations(id),
  bounty_id uuid REFERENCES public.bounties(id),
  initiator_id uuid NOT NULL, respondent_id uuid, reason text NOT NULL,
  evidence_json jsonb, status text NOT NULL DEFAULT 'open',
  resolution text, winner text, resolved_by uuid, resolved_at timestamptz,
  hold_amount numeric(12, 2) NOT NULL DEFAULT 0, escalated boolean DEFAULT false,
  stripe_dispute_id text, dispute_stage text, reason_code text,
  last_activity_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, balance numeric DEFAULT 0, balance_on_hold numeric DEFAULT 0);
`);

await db.query(
  `INSERT INTO public.bounties (id, poster_id, user_id, accepted_by, status, amount) VALUES
     ($1, $3, $3, $4, 'cancellation_requested', 40), ($2, $3, $3, NULL, 'open', 25)`,
  [B1, B2, P, H],
);
await db.query(
  `INSERT INTO public.bounty_cancellations (id, bounty_id, requester_id, requester_type, reason) VALUES
     ($1, $2, $4, 'hunter', 'Family emergency'), ($3, $5, $6, 'poster', 'Posted by mistake')`,
  [C1, B1, C2, H, B2, P],
);

// Pre-migration state from git.
await db.exec(between(SYNC, 'drop policy if exists "bounty_cancellations_select_related"', 'drop policy if exists "bounty_cancellations_insert_related"'));
await db.exec(between(LOCKDOWN, '-- ── 1. bounty_disputes policies', '-- ── 4. Participant escalation'));
const HOLD_FNS = between(HOLDS, 'CREATE OR REPLACE FUNCTION public.fn_open_dispute_hold(p_dispute_id integer)', 'CREATE OR REPLACE FUNCTION public.apply_dispute_loss_transaction');
await db.exec(HOLD_FNS);
await db.exec(`
REVOKE EXECUTE ON FUNCTION public.fn_open_dispute_hold(integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.fn_open_dispute_hold(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_open_dispute_hold(integer) TO authenticated, service_role;
`);

// ─── Baseline: why the client rollback never worked ─────────────────────────
console.log('\nbaseline (today: insert, then hold, then DELETE on failure)');
const direct = await as('authenticated', user(P),
  `INSERT INTO public.bounty_disputes (cancellation_id, bounty_id, initiator_id, reason, status)
   VALUES ($1, $2, $3, 'direct insert', 'open') RETURNING id`, [C1, B1, P]);
check('a participant can insert a dispute directly', !direct.error && direct.rows?.length === 1, direct.error);
const del = await as('authenticated', user(P), `DELETE FROM public.bounty_disputes WHERE id = $1`, [direct.rows?.[0]?.id]);
check('...but cannot delete it (no grant, no policy, guard trigger)', /permission denied|dispute_change_requires_admin/.test(del.error ?? ''), del);
check('...so the dispute stays behind', (await disputeCount()) === 1);
const rpcBefore = await open(P, C1, P);
check('the new RPC is not there yet (client takes the fallback path)', /does not exist/.test(rpcBefore.error ?? ''), rpcBefore);
await db.exec(`DELETE FROM public.bounty_disputes`);

// ─── Apply (twice) ──────────────────────────────────────────────────────────
await db.exec(MIGRATION);
await db.exec(MIGRATION);
check('migration applies twice', true);

// ─── Opens a dispute for a participant ──────────────────────────────────────
console.log('\nopen');
const byPoster = await open(P, C1, P);
const row = byPoster.rows?.[0];
check('poster opens a dispute in one call', !byPoster.error && byPoster.rows?.length === 1, byPoster.error);
check('row: open, on the request\'s bounty, by the caller',
  row?.status === 'open' && row?.bounty_id === B1 && row?.cancellation_id === C1 && row?.initiator_id === P && row?.evidence_json === null,
  row);
const byHunter = await open(H, C1, H, 'I asked to cancel for a real reason.');
check('the accepted hunter can open one too', !byHunter.error && byHunter.rows?.length === 1, byHunter.error);

// ─── Same refusals as a direct insert ───────────────────────────────────────
console.log('\nrefusals');
let n = await disputeCount();
const spoof = await open(P, C1, H);
check('initiator must be the caller', /dispute_initiator_must_be_caller|row-level security/.test(spoof.error ?? '') && (await disputeCount()) === n, spoof);
const stranger = await open(S, C1, S);
check('a stranger cannot see the request (not found)', /not found/.test(stranger.error ?? '') && (await disputeCount()) === n, stranger);
const notHired = await open(P, C2, P);
check('no dispute on a bounty nobody was hired for', /dispute_requires_bounty_participant|row-level security/.test(notHired.error ?? '') && (await disputeCount()) === n, notHired);
const noUser = await as('authenticated', {}, 'SELECT * FROM public.create_cancellation_dispute($1, $2, $3)', [C1, P, 'x']);
check('no signed-in user: refused', /authentication required/.test(noUser.error ?? ''), noUser);
const anon = await as('anon', {}, 'SELECT * FROM public.create_cancellation_dispute($1, $2, $3)', [C1, P, 'x']);
check('anon cannot call it', /permission denied/.test(anon.error ?? ''), anon);

// ─── Hold failure rolls the dispute back ────────────────────────────────────
console.log('\nhold failure');
await db.exec(`
CREATE OR REPLACE FUNCTION public.fn_open_dispute_hold(p_dispute_id integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN RAISE EXCEPTION 'hold could not be placed for %', p_dispute_id; END $$;`);
n = await disputeCount();
const holdFails = await open(P, C1, P);
check('the call reports the hold failure', /hold could not be placed/.test(holdFails.error ?? ''), holdFails);
check('and leaves no dispute behind', (await disputeCount()) === n, { before: n, after: await disputeCount() });
await db.exec(HOLD_FNS);
const again = await open(P, C1, P);
check('with the hold working again, the same call succeeds', !again.error && again.rows?.length === 1, again.error);

// ─── Shape and grants ───────────────────────────────────────────────────────
console.log('\ngrants');
const fn = (await db.query(
  `SELECT p.prosecdef,
          has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
          has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
          has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_exec
     FROM pg_proc p WHERE p.proname = 'create_cancellation_dispute'`)).rows;
check('exactly one create_cancellation_dispute', fn.length === 1, fn.length);
check('SECURITY INVOKER (RLS and the guard apply)', fn[0]?.prosecdef === false, fn[0]);
check('anon: no EXECUTE', fn[0]?.anon_exec === false, fn[0]);
check('authenticated and service_role: EXECUTE', fn[0]?.auth_exec === true && fn[0]?.svc_exec === true, fn[0]);

// ─── Rollback ───────────────────────────────────────────────────────────────
console.log('\nrollback');
await db.exec(ROLLBACK);
const left = (await db.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'create_cancellation_dispute'`)).rows[0].n;
check('rollback drops the function', left === 0 && ROLLBACK.includes('DROP FUNCTION'), { left, ROLLBACK });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
