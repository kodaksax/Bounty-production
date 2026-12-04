/* scripts/verify-wallet-one-settlement-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261204150000_wallet_one_settlement_per_bounty.sql on an
 * in-process PostgreSQL (PGlite):
 *
 *   - the pre-check refuses to build the index over existing duplicate
 *     settlement rows, names them, and leaves every row untouched;
 *   - once applied (twice: idempotent), a second pending/completed release or
 *     refund for the same bounty is REJECTED with 23505 — probed inside
 *     transactions that are rolled back, so the guardrail is shown to fire;
 *   - what must stay allowed still is: failed rows, NULL bounty_id refunds
 *     (Stripe deposit refunds), escrow/withdrawal rows, other bounties, and
 *     the pending -> completed promotion done by apply_release_tx /
 *     apply_refund_tx (read from their own migrations);
 *   - apply_release_tx / apply_refund_tx are idempotent on a pending row, the
 *     property the wallet function's "verify by calling again" relies on.
 *
 * Runs twice: once with enum-typed type/status columns (production) and once
 * with the baseline text columns.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-wallet-one-settlement-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (f) => fs.readFileSync(`${REPO}/supabase/migrations/${f}`, 'utf8');

const MIGRATION = read('20261204150000_wallet_one_settlement_per_bounty.sql');
const APPLY_RELEASE = read('20260418_add_apply_release_rpc.sql');
const APPLY_REFUND = read('20260712_add_apply_refund_tx_rpc.sql');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const P = '00000000-0000-4000-8000-0000000000a1'; // poster
const H = '00000000-0000-4000-8000-0000000000b1'; // hunter
const B1 = '00000000-0000-4000-8000-0000000001b1';
const B2 = '00000000-0000-4000-8000-0000000001b2';
const B3 = '00000000-0000-4000-8000-0000000001b3';
const B4 = '00000000-0000-4000-8000-0000000001b4';

async function suite(label, columnTypes) {
  console.log(`\n=== ${label} ===`);
  const db = await PGlite.create();
  const q = (sql, params) => db.query(sql, params);
  const one = async (sql, params) => (await q(sql, params)).rows[0];
  async function errorOf(sql, params) {
    try { await q(sql, params); return null; } catch (e) { return { code: e.code, message: e.message }; }
  }
  // Multi-statement files (the migration) go through exec.
  async function execErrorOf(sql) {
    try { await db.exec(sql); return null; } catch (e) { return { code: e.code, message: e.message }; }
  }
  // Runs `sql` inside a transaction that is always rolled back; returns the
  // error (or null) and proves nothing persisted.
  async function rolledBackProbe(sql, params) {
    await q('BEGIN');
    let err = null;
    try { await q(sql, params); } catch (e) { err = { code: e.code, message: e.message }; }
    await q('ROLLBACK');
    return err;
  }

  await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
${columnTypes === 'enum' ? `
CREATE TYPE public.wallet_tx_type_enum AS ENUM ('escrow','release','refund','deposit','withdrawal','dispute_loss','admin_adjustment');
CREATE TYPE public.wallet_tx_status_enum AS ENUM ('pending','completed','failed','manually_paid');` : ''}
CREATE TABLE public.profiles (id uuid PRIMARY KEY, balance numeric(12,2) DEFAULT 0, updated_at timestamptz DEFAULT now());
CREATE TABLE public.bounties (id uuid PRIMARY KEY);
CREATE TABLE public.wallet_transactions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  bounty_id   uuid REFERENCES public.bounties(id) ON DELETE SET NULL,
  type        ${columnTypes === 'enum' ? 'public.wallet_tx_type_enum' : 'text'} NOT NULL,
  amount      numeric(12,2) NOT NULL,
  description text,
  status      ${columnTypes === 'enum' ? 'public.wallet_tx_status_enum' : 'text'} NOT NULL DEFAULT 'pending',
  metadata    jsonb DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
`);
  await q(`INSERT INTO public.profiles (id, balance) VALUES ($1, 100), ($2, 0)`, [P, H]);
  await q(`INSERT INTO public.bounties (id) VALUES ($1), ($2), ($3), ($4)`, [B1, B2, B3, B4]);
  await db.exec(APPLY_RELEASE);
  await db.exec(APPLY_REFUND);

  const ins = (bounty, type, status, user = H) =>
    `INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status)
     VALUES ('${user}', ${bounty ? `'${bounty}'` : 'NULL'}, '${type}', 10, '${status}')`;
  const countAll = async () => Number((await one(`SELECT count(*) AS n FROM public.wallet_transactions`)).n);
  const indexExists = async () =>
    !!(await one(`SELECT 1 AS x FROM pg_indexes WHERE indexname = 'idx_wallet_tx_one_settlement_per_bounty'`));

  // ── 1. Pre-existing duplicates block the migration, nothing is modified ──
  console.log('pre-check');
  await q(ins(B1, 'escrow', 'completed', P));
  await q(ins(B1, 'release', 'completed'));
  await q(ins(B1, 'refund', 'pending', P)); // the shape the race produces
  const before = await countAll();
  const blocked = await execErrorOf(MIGRATION);
  check('migration refuses to build over existing duplicates', blocked !== null, blocked);
  check('refusal names the bounty and says nothing was modified',
    !!blocked && blocked.message.includes(B1) && blocked.message.includes('does not modify financial rows'), blocked?.message);
  await q('ROLLBACK').catch(() => {}); // the file's own BEGIN is left open by the RAISE
  check('no index was created', !(await indexExists()));
  check('no financial row was deleted or changed', (await countAll()) === before);

  // Operator reconciles by hand (outside this migration).
  await q(`UPDATE public.wallet_transactions SET status = 'failed' WHERE bounty_id = $1 AND type = 'refund'`, [B1]);

  // ── 2. Applies cleanly, twice ────────────────────────────────────────────
  console.log('apply');
  check('applies after reconciliation', (await execErrorOf(MIGRATION)) === null);
  check('applies a second time (idempotent)', (await execErrorOf(MIGRATION)) === null);
  check('index exists', await indexExists());
  check('row count unchanged by the migration', (await countAll()) === before);

  // ── 3. The bad cases are REJECTED (rolled-back probes) ───────────────────
  console.log('rejects a second settlement for a bounty');
  const dupRelease = await rolledBackProbe(ins(B1, 'release', 'pending'));
  check('second release (pending) vs completed release -> 23505', dupRelease?.code === '23505', dupRelease);
  const refundAfterRelease = await rolledBackProbe(ins(B1, 'refund', 'completed', P));
  check('refund after a release -> 23505', refundAfterRelease?.code === '23505', refundAfterRelease);

  await q(ins(B2, 'escrow', 'completed', P));
  await q(ins(B2, 'release', 'pending'));
  const racing = await rolledBackProbe(ins(B2, 'release', 'pending'));
  check('two concurrent pending releases -> 23505', racing?.code === '23505', racing);
  const raceRefund = await rolledBackProbe(ins(B2, 'refund', 'pending', P));
  check('pending refund racing a pending release -> 23505', raceRefund?.code === '23505', raceRefund);
  const probeLeftNothing = Number((await one(
    `SELECT count(*) AS n FROM public.wallet_transactions WHERE bounty_id = $1 AND type IN ('release','refund')`, [B2])).n);
  check('rolled-back probes left exactly the one original row', probeLeftNothing === 1, probeLeftNothing);

  // A concurrent insert from a second session is also refused (the edge
  // function's real race), not just a same-session duplicate.
  const outside = await errorOf(ins(B2, 'release', 'completed'));
  check('committed duplicate outside a transaction -> 23505', outside?.code === '23505', outside);

  // ── 4. What must stay allowed ────────────────────────────────────────────
  console.log('still allowed');
  check('failed release rows do not count', (await rolledBackProbe(ins(B1, 'release', 'failed'))) === null);
  check('escrow rows unaffected', (await rolledBackProbe(ins(B3, 'escrow', 'completed', P))) === null);
  check('withdrawals unaffected', (await rolledBackProbe(ins(null, 'withdrawal', 'pending'))) === null);
  await q(ins(null, 'refund', 'completed', P));
  check('many NULL-bounty refunds (Stripe deposit refunds) allowed',
    (await rolledBackProbe(ins(null, 'refund', 'completed', P))) === null);
  check('a settlement on a different bounty allowed', (await rolledBackProbe(ins(B3, 'release', 'pending'))) === null);

  // ── 5. Promotion and idempotent finalize work under the index ────────────
  console.log('apply_*_tx under the index');
  const pendingRel = (await one(`SELECT id FROM public.wallet_transactions WHERE bounty_id = $1 AND type = 'release'`, [B2])).id;
  const first = await one(`SELECT applied FROM public.apply_release_tx($1, $2, 10)`, [pendingRel, H]);
  const second = await one(`SELECT applied FROM public.apply_release_tx($1, $2, 10)`, [pendingRel, H]);
  const hunterBal = Number((await one(`SELECT balance FROM public.profiles WHERE id = $1`, [H])).balance);
  check('apply_release_tx promotes pending -> completed under the index', first.applied === true);
  check('calling it again is a no-op (applied=false)', second.applied === false);
  check('hunter credited exactly once', hunterBal === 10, hunterBal);

  await q(ins(B4, 'escrow', 'completed', P));
  const refundRow = (await one(
    `INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status)
     VALUES ($1, $2, 'refund', 25, 'pending') RETURNING id`, [P, B4])).id;
  const r1 = await one(`SELECT applied FROM public.apply_refund_tx($1, $2, 25)`, [refundRow, P]);
  const r2 = await one(`SELECT applied FROM public.apply_refund_tx($1, $2, 25)`, [refundRow, P]);
  const posterBal = Number((await one(`SELECT balance FROM public.profiles WHERE id = $1`, [P])).balance);
  check('apply_refund_tx promotes once, then no-ops', r1.applied === true && r2.applied === false);
  check('poster credited exactly once', posterBal === 125, posterBal);

  // Deleting only a still-pending row (the wallet function's rollback after a
  // definitive RPC error) can never remove a completed settlement.
  const delCompleted = await q(
    `DELETE FROM public.wallet_transactions WHERE id = $1 AND status = 'pending' RETURNING id`, [refundRow]);
  check("status='pending'-scoped delete leaves a completed row alone", delCompleted.rows.length === 0);

  await db.close();
}

await suite('enum columns (production)', 'enum');
await suite('text columns (baseline schema)', 'text');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
