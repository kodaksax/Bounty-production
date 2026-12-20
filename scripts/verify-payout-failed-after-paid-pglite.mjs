/* Checks 20261220120000_refund_payout_failed_after_paid.sql and its rollback on
 * an in-process PostgreSQL. wallet_move, the settlement trigger and the two
 * completed-withdrawal CHECKs are loaded from their own migrations, so this
 * runs the real ones. No Stripe call is made.
 *
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-payout-failed-after-paid-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = p => fs.readFileSync(path.join(REPO, p), 'utf8');
const NAME = '20261220120000_refund_payout_failed_after_paid';
const MIGRATION = read(`supabase/migrations/${NAME}.sql`);
const ROLLBACK = read(`supabase/rollbacks/production/${NAME}.down.sql`);
const cut = (file, re) => {
  const m = read(`supabase/migrations/${file}`).match(re);
  if (!m) throw new Error(`not found in ${file}: ${re}`);
  return m[0];
};

const db = await PGlite.create();
let failed = 0;
const check = (name, ok, detail) => {
  console.log(ok ? '  ok  ' : '  FAIL', name, ok ? '' : JSON.stringify(detail));
  if (!ok) failed++;
};

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
CREATE TYPE public.wallet_tx_type_enum AS ENUM ('withdrawal','deposit','release','refund');
CREATE TYPE public.wallet_tx_status_enum AS ENUM ('pending','completed','failed','manually_paid');
CREATE TYPE public.settlement_state_enum AS ENUM ('ledger_only','stripe_pending','stripe_settled','stripe_failed');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, balance numeric(10,2) NOT NULL DEFAULT 0,
  withdrawable_balance numeric(10,2) NOT NULL DEFAULT 0, balance_on_hold numeric DEFAULT 0, updated_at timestamptz);
CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid,
  type public.wallet_tx_type_enum, amount numeric, status public.wallet_tx_status_enum, metadata jsonb,
  created_at timestamptz DEFAULT now(), updated_at timestamptz, completed_at timestamp,
  stripe_transfer_id text, stripe_payout_id text, stripe_payout_status text, stripe_charge_id text,
  stripe_payment_intent_id text, stripe_refund_id text, withdrawable_delta numeric(10,2),
  settlement_state public.settlement_state_enum);
${cut('20261203120000_wallet_two_balances.sql', /CREATE OR REPLACE FUNCTION public\.wallet_move\([\s\S]*?\n\$(function)?\$;/)}
${cut('20260824010200_derive_settlement_state_trigger.sql', /CREATE OR REPLACE FUNCTION public\.fn_settlement_state_for\([\s\S]*?\n\$\$;/)}
${cut('20260824010200_derive_settlement_state_trigger.sql', /CREATE OR REPLACE FUNCTION public\.fn_derive_settlement_state\([\s\S]*?\n\$\$;/)}
${cut('20260824010200_derive_settlement_state_trigger.sql', /CREATE TRIGGER trg_wallet_tx_derive_settlement_state[\s\S]*?;/)}
${cut('20260911000100_withdrawal_settlement_evidence.sql', /ALTER TABLE public\.wallet_transactions\s+ADD CONSTRAINT wallet_transactions_completed_withdrawal_requires_settlement[\s\S]*?\n {4}\);/)}
`);

const U = '00000000-0000-0000-0000-000000000001';
const one = async (sql, p) => (await db.query(sql, p)).rows[0];
const reset = () => db.exec(`DELETE FROM public.wallet_transactions; DELETE FROM public.profiles;
  INSERT INTO public.profiles (id, balance, withdrawable_balance) VALUES ('${U}', 2, 0);`);
const withdrawal = async status =>
  (await one(
    `INSERT INTO public.wallet_transactions (user_id,type,amount,status,metadata,stripe_transfer_id,stripe_payout_id,stripe_payout_status,completed_at,withdrawable_delta)
     VALUES ($1,'withdrawal',-45,$2::public.wallet_tx_status_enum,'{"payout_status":"paid"}','tr_1','po_1',$3,now(),-45) RETURNING id`,
    [U, status, status === 'completed' ? 'paid' : null]
  )).id;
const fail = (id, payout) =>
  one(`SELECT * FROM public.fail_legacy_withdrawal($1,$2,NULL,$3,'{"payout_status":"failed"}')`, [id, U, payout]);
const money = async () => {
  const r = await one(`SELECT balance::float b, withdrawable_balance::float w FROM public.profiles WHERE id=$1`, [U]);
  return `${r.b}/${r.w}`;
};
const row = id => one(`SELECT *, withdrawable_delta::float wd FROM public.wallet_transactions WHERE id=$1`, [id]);

console.log('before (today)');
await db.exec(ROLLBACK);
await reset();
let id = await withdrawal('completed');
check('a late failure is not refunded: the bug', !(await fail(id, 'po_1')).refunded && (await money()) === '2/0');

console.log('migration');
await db.exec(MIGRATION);
await db.exec(MIGRATION);
await reset();
id = await withdrawal('completed');
check('another payout cannot undo it', !(await fail(id, 'po_other')).refunded && (await money()) === '2/0');
check('neither can a call naming no payout', !(await fail(id, null)).refunded && (await money()) === '2/0');
check('its own payout refunds it', (await fail(id, 'po_1')).refunded === true, await row(id));
check('as earned money', (await money()) === '47/45', await money());
let r = await row(id);
check('row is failed, not completed, nets to 0',
  r.status === 'failed' && r.completed_at === null && r.wd === 0 && r.metadata.payout_status === 'failed', r);
check('and no longer reads as settled', r.settlement_state !== 'stripe_settled', r.settlement_state);
check('a second delivery refunds nothing', !(await fail(id, 'po_1')).refunded && (await money()) === '47/45');

await reset();
id = await withdrawal('pending');
check('a pending withdrawal still works as before', (await fail(id, 'po_1')).refunded && (await money()) === '47/45');
await reset();
id = await withdrawal('manually_paid');
check('one settled by hand is never touched', !(await fail(id, 'po_1')).refunded && (await money()) === '2/0');

const FN = 'public.fail_legacy_withdrawal(uuid,uuid,text,text,jsonb)';
const can = role => one(`SELECT has_function_privilege($1,$2,'EXECUTE') ok`, [role, FN]);
check('only the server may call it',
  !(await can('anon')).ok && !(await can('authenticated')).ok && (await can('service_role')).ok);

console.log('rollback');
await db.exec(ROLLBACK);
await reset();
id = await withdrawal('completed');
check('old behaviour is back', !(await fail(id, 'po_1')).refunded);

console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
