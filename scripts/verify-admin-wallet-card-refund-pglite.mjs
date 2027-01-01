/* scripts/verify-admin-wallet-card-refund-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20270101120000_admin_wallet_card_refund.sql
 * and its rollback: the refund and its audit row are written together or not
 * at all, the existing limits still apply, and only the service role can run
 * it. begin_wallet_card_refund and wallet_move come from their own migration.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-admin-wallet-card-refund-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const TWO = read('supabase/migrations/20261203120000_wallet_two_balances.sql');
const MIGRATION = read('supabase/migrations/20270101120000_admin_wallet_card_refund.sql');
const ROLLBACK = read('supabase/rollbacks/production/20270101120000_admin_wallet_card_refund.down.sql');

function fn(name) {
  const start = TWO.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  const end = TWO.indexOf('$function$;', start);
  return TWO.slice(start, end + '$function$;'.length);
}

const db = await PGlite.create();
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}
const err = async (f) => { try { await f(); return null; } catch (e) { return e; } };
const q = async (sql, params) => (await db.query(sql, params)).rows;
async function as(role, sql, params) {
  await db.exec(`SET ROLE ${role}`);
  try { return await q(sql, params); } finally { await db.exec('RESET ROLE'); }
}

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE supabase_admin NOLOGIN;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, balance numeric NOT NULL DEFAULT 0, withdrawable_balance numeric NOT NULL DEFAULT 0,
  balance_on_hold numeric DEFAULT 0, balance_frozen boolean DEFAULT false, account_status text DEFAULT 'active', updated_at timestamptz);
CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, type text, amount numeric,
  description text, status text, withdrawable_delta numeric, metadata jsonb DEFAULT '{}', stripe_payment_intent_id text,
  created_at timestamptz DEFAULT now());
CREATE TABLE public.admin_action_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), admin_user_id uuid NOT NULL, action_type text NOT NULL,
  target_user_id uuid NOT NULL, target_transaction_id uuid, amount numeric(12,2), reason text NOT NULL, result text NOT NULL, metadata jsonb,
  CONSTRAINT admin_action_log_action_type_check CHECK (action_type = ANY (ARRAY['role_change'::text, 'cancellation_approved'::text])),
  CONSTRAINT admin_action_log_result_check CHECK (result = ANY (ARRAY['success','failure'])));
CREATE FUNCTION public.wallet_uncleared_earnings_hold(p_user_id uuid) RETURNS numeric LANGUAGE sql AS 'SELECT 0::numeric';
`);
await db.exec(fn('wallet_move'));
await db.exec(fn('begin_wallet_card_refund'));
await db.exec(MIGRATION);
await db.exec(MIGRATION);
check('applies twice', true);

const ADMIN = '00000000-0000-4000-8000-0000000000aa';
const U = '00000000-0000-4000-8000-000000000001';
const deposit = (amount, daysAgo, pi) => q(`INSERT INTO public.wallet_transactions (user_id, type, amount, status, stripe_payment_intent_id, created_at)
  VALUES ($1, 'deposit', $2, 'completed', $3, now() - make_interval(days => $4))`, [U, amount, pi, daysAgo]);
await q(`INSERT INTO public.profiles (id, balance, withdrawable_balance) VALUES ($1, 65, 20)`, [U]);
await deposit(35, 5, 'pi_new');
await deposit(10, 200, 'pi_old');
const run = (amount, reason = 'asked support', admin = ADMIN) =>
  as('service_role', `SELECT public.admin_begin_wallet_card_refund($1, $2, $3, $4) AS p`, [admin, U, amount, reason]);
const state = async () => ({
  bal: Number((await q(`SELECT balance FROM public.profiles WHERE id=$1`, [U]))[0].balance),
  refunds: (await q(`SELECT count(*)::int n FROM public.wallet_transactions WHERE type='refund'`))[0].n,
  logs: (await q(`SELECT count(*)::int n FROM public.admin_action_log`))[0].n,
});
const untouched = async (label, e, re) => {
  const s = await state();
  check(label, e && re.test(e.message) && s.bal === 65 && s.refunds === 0 && s.logs === 0, { e: e?.message, s });
};

await untouched('more than the unspent part (45): refused, nothing written', await err(() => run(46)), /refund_exceeds_unspent/);
await untouched('no reason: refused', await err(() => run(45, '  ')), /reason_required/);
await untouched('no amount: refused', await err(() => run(null)), /amount_required/);
await untouched('no admin: refused', await err(() => run(45, 'x', null)), /admin_required/);
await q(`UPDATE public.profiles SET account_status='suspended' WHERE id=$1`, [U]);
await untouched('suspended account: refused', await err(() => run(45)), /account_not_active/);
await q(`UPDATE public.profiles SET account_status='active' WHERE id=$1`, [U]);
for (const role of ['anon', 'authenticated']) {
  await untouched(`${role} cannot run it`, await err(() => as(role, `SELECT public.admin_begin_wallet_card_refund($1, $2, 45, 'x')`, [ADMIN, U])), /permission denied/);
}

// No audit row, no refund.
await db.exec(`ALTER TABLE public.admin_action_log ADD CONSTRAINT block_all CHECK (false) NOT VALID`);
await untouched('audit row cannot be written: the refund is undone too', await err(() => run(45)), /block_all/);
await db.exec(`ALTER TABLE public.admin_action_log DROP CONSTRAINT block_all`);

const [{ p }] = await run(45);
const s = await state();
check('returns the plan: 35 to the card, 10 too old', p.allocations.length === 1 && Number(p.allocations[0].amount) === 35 && Number(p.support_amount) === 10, p);
check('wallet down by the card part only', s.bal === 30 && s.refunds === 1, s);
const [log] = await q(`SELECT * FROM public.admin_action_log`);
check('one audit row: who, whom, how much, why', s.logs === 1 && log.admin_user_id === ADMIN && log.target_user_id === U && log.action_type === 'wallet_card_refund' && Number(log.amount) === 35 && log.reason === 'asked support' && log.result === 'success', log);
check('sending the same request again is refused', /refund_exceeds_unspent/.test((await err(() => run(45)))?.message ?? '') && (await state()).bal === 30);

const def = (await q(`SELECT pg_get_constraintdef(oid) d FROM pg_constraint WHERE conname='admin_action_log_action_type_check'`))[0].d;
check('the types already allowed are kept', /role_change/.test(def) && /cancellation_approved/.test(def) && (def.match(/wallet_card_refund/g) ?? []).length === 1, def);

await db.exec(ROLLBACK);
check('rollback removes the function and keeps the log', /does not exist/.test((await err(() => run(1)))?.message ?? '') && (await state()).logs === 1);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
