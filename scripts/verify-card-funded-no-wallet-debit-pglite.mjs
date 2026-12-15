/* scripts/verify-card-funded-no-wallet-debit-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261215120000_card_funded_never_debits_wallet.sql on an
 * in-process PostgreSQL (PGlite): a bounty is paid by the poster's card or by
 * the poster's wallet, never both.
 *
 * Starts from the rollback file, i.e. the live bodies before the fix, and
 * reproduces the double charge there first. If that reproduction ever stops
 * failing, the checks after it prove nothing.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-card-funded-no-wallet-debit-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, 'supabase', p), 'utf8').replace(/\r\n/g, '\n');

const NAME = '20261215120000_card_funded_never_debits_wallet';
const MIGRATION = read(`migrations/${NAME}.sql`);
const ROLLBACK = read(`rollbacks/production/${NAME}.down.sql`);

/** One CREATE FUNCTION statement, taken from the migration that defines it. */
function fnFrom(file, name) {
  const src = read(`migrations/${file}`);
  const start = src.search(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\s*\\(`, 'i'));
  if (start < 0) throw new Error(`${name} not found in ${file}`);
  const rest = src.slice(start);
  const tag = rest.match(/\bAS\s+(\$\w*\$)/i)[1];
  const open = rest.indexOf(tag);
  const end = rest.indexOf(tag, open + tag.length) + tag.length;
  return `${rest.slice(0, end)};`;
}

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const db = await PGlite.create();
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const errorOf = async (sql, params) => {
  try { await db.query(sql, params); return null; } catch (e) { return { code: e.code, message: e.message }; }
};

const P = '00000000-0000-4000-8000-0000000000a1'; // poster
const H = '00000000-0000-4000-8000-0000000000b1'; // hunter
const X = '00000000-0000-4000-8000-0000000000c1'; // someone else

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS; CREATE ROLE supabase_admin NOLOGIN;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(auth.jwt()->>'sub', '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt()->>'role' $$;
CREATE TYPE public.wallet_tx_type_enum AS ENUM ('escrow','release','refund','deposit','withdrawal','dispute_loss','admin_adjustment');
CREATE TYPE public.wallet_tx_status_enum AS ENUM ('pending','completed','failed','manually_paid');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, balance numeric(10,2) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  withdrawable_balance numeric(10,2) NOT NULL DEFAULT 0, balance_on_hold numeric DEFAULT 0, balance_frozen boolean DEFAULT false,
  account_status text DEFAULT 'active', updated_at timestamptz DEFAULT now());
CREATE TABLE public.bounties (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), poster_id uuid, user_id uuid, title text, amount numeric,
  is_for_honor boolean DEFAULT false, status text DEFAULT 'open', funding_mode text DEFAULT 'at_accept',
  payment_architecture_version smallint DEFAULT 1, accepted_by uuid, accepted_request_id uuid,
  requires_id_verified boolean DEFAULT false, trust_tier text DEFAULT 'standard', updated_at timestamptz DEFAULT now());
CREATE TABLE public.bounty_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, status text DEFAULT 'pending', updated_at timestamptz);
CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, bounty_id uuid, type public.wallet_tx_type_enum,
  amount numeric, description text, status public.wallet_tx_status_enum, metadata jsonb, withdrawable_delta numeric,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE UNIQUE INDEX one_escrow ON public.wallet_transactions (bounty_id) WHERE type = 'escrow' AND status = 'completed';
CREATE TABLE public.bounty_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, poster_id uuid, amount numeric, status text);
CREATE TABLE public.bounty_v3_funding (bounty_id uuid PRIMARY KEY, state text);
CREATE TABLE public.bounty_owner_refund_claims (bounty_id uuid PRIMARY KEY);
CREATE FUNCTION public.assert_account_active(p uuid) RETURNS void LANGUAGE sql AS $$ SELECT $$;
INSERT INTO public.profiles (id, balance) VALUES ('${P}', 1000), ('${H}', 0), ('${X}', 0);
`);
for (const [file, name] of [
  ['20261203120000_wallet_two_balances.sql', 'wallet_move'],
  ['20261203120000_wallet_two_balances.sql', 'wallet_debit_spend'],
  ['20261002180000_bounty_funding_status_read_model.sql', 'fn_bounty_funding_held'],
  ['20261207190000_offer_rules_review_fixes.sql', 'fn_bounty_funding_taken'],
]) await db.exec(fnFrom(file, name));
await db.exec(ROLLBACK); // the bodies that were live before the fix
await db.exec(fnFrom('20260823120000_deferred_bounty_funding_pay_at_accept.sql', 'fn_accept_bounty_request'));
await db.exec(`CREATE TRIGGER enforce_funding BEFORE UPDATE ON public.bounties FOR EACH ROW
  EXECUTE FUNCTION public.fn_bounties_enforce_funding_before_work();`);

const asUser = (id) => db.query(`SELECT set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: id, role: 'authenticated' })]);
const asService = () => db.query(`SELECT set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ role: 'service_role' })]);
const balance = async () => Number((await one(`SELECT balance FROM profiles WHERE id=$1`, [P])).balance);
const version = async (b) => Number((await one(`SELECT payment_architecture_version v FROM bounties WHERE id=$1`, [b])).v);
const escrows = async (b) => (await q(`SELECT 1 FROM wallet_transactions WHERE bounty_id=$1 AND type='escrow'`, [b])).length;
async function bounty(over = {}) {
  const row = { poster_id: P, user_id: P, title: 't', amount: 25, ...over };
  const keys = Object.keys(row);
  const b = (await one(`INSERT INTO bounties (${keys}) VALUES (${keys.map((_, i) => `$${i + 1}`)}) RETURNING id`, Object.values(row))).id;
  const r = (await one(`INSERT INTO bounty_requests (bounty_id, hunter_id) VALUES ($1,$2) RETURNING id`, [b, H])).id;
  return { b, r };
}
const pay = (b, status) => db.query(`INSERT INTO bounty_payments (bounty_id, poster_id, amount, status) VALUES ($1,$2,25,$3)`, [b, P, status]);
const hire = async (r) => { await asUser(P); const e = await errorOf(`SELECT * FROM fn_accept_bounty_request($1)`, [r]); await asService(); return e; };
const claim = async (b, who = P, v = 2) => (await one(`SELECT fn_claim_stripe_funding($1,$2,$3) r`, [b, who, v])).r;
const walletEscrow = (b) => errorOf(`SELECT * FROM apply_escrow($1,$2,25,'x')`, [P, b]);

await asService();
console.log('\n=== before the fix: the double charge reproduces ===');
{
  const { b, r } = await bounty();
  const upd = await errorOf(`UPDATE bounties SET payment_architecture_version = 2 WHERE id=$1`, [b]);
  check("the old /create's version update is refused", upd?.message === 'bounty_payment_architecture_version_is_immutable', upd);
  await pay(b, 'captured');
  const before = await balance();
  const e = await hire(r);
  check('hire ALSO debits the wallet for a card-paid bounty', !e && before - (await balance()) === 25, { e, before, after: await balance() });
}

await db.exec(MIGRATION);
await db.exec(MIGRATION); // idempotent

console.log('\n=== after: card-funded ===');
{
  const { b, r } = await bounty();
  check('claim succeeds and sets the version', (await claim(b)) === null && (await version(b)) === 2);
  check('repeating the claim is a no-op', (await claim(b)) === null && (await version(b)) === 2);
  check('claiming the other card version is refused', (await claim(b, P, 3)) === 'version_conflict');
  const before = await balance();
  const unpaid = await hire(r);
  check('no hire before the card payment goes through', unpaid?.message === 'bounty_not_funded', unpaid);
  await pay(b, 'captured');
  const e = await hire(r);
  const row = await one(`SELECT status, accepted_by FROM bounties WHERE id=$1`, [b]);
  check('hire works and the wallet is untouched', !e && row.status === 'in_progress' && row.accepted_by === H && (await balance()) === before && (await escrows(b)) === 0, { e, row, bal: await balance() });
  const w = await walletEscrow(b);
  check('/wallet/escrow and /wallet/release cannot debit it either', w?.message === 'bounty_funded_by_card' && (await balance()) === before, w);
}
{
  const { b, r } = await bounty();
  await claim(b, P, 3);
  await db.query(`INSERT INTO bounty_v3_funding VALUES ($1,'authorized')`, [b]);
  const before = await balance();
  check('v3 (authorized card) hires without a wallet debit', !(await hire(r)) && (await balance()) === before && (await escrows(b)) === 0);
}
for (const [status, blocked] of [['pending_payment', true], ['captured', true], ['failed', true], ['refunded', false], ['canceled', false]]) {
  const { b, r } = await bounty(); // a row the old bug left at version 1
  await pay(b, status);
  const before = await balance();
  const e = await hire(r);
  check(`version-1 bounty with a ${status} card payment: wallet ${blocked ? 'not debited, hire refused' : 'pays as normal'}`,
    blocked ? e?.message === 'bounty_funded_by_card' && (await balance()) === before : !e && before - (await balance()) === 25, e);
}

console.log('\n=== after: wallet-funded is unchanged, and blocks the card ===');
{
  const { b, r } = await bounty();
  const before = await balance();
  check('hire debits the wallet once', !(await hire(r)) && before - (await balance()) === 25 && (await escrows(b)) === 1);
  check('then the card cannot be charged', (await claim(b)) === 'funded_by_wallet' && (await version(b)) === 1);
  const again = await one(`SELECT applied FROM apply_escrow($1,$2,25,'x')`, [P, b]);
  check('a repeated escrow call stays a no-op', again.applied === false && before - (await balance()) === 25);
}
{
  const { b } = await bounty({ funding_mode: 'at_post' }); // wallet debited at insert
  await db.query(`INSERT INTO wallet_transactions (user_id,bounty_id,type,amount,status) VALUES ($1,$2,'escrow',-25,'completed')`, [P, b]);
  check('a bounty paid from the wallet at post refuses the card', (await claim(b)) === 'funded_by_wallet');
}
{
  const { r } = await bounty({ amount: 100000 });
  const e = await hire(r);
  check('a short wallet still reports insufficient funds', e?.code === '23514' && /insufficient/i.test(e.message), e);
}

console.log('\n=== after: who and when ===');
{
  const { b } = await bounty();
  check('only the poster', (await claim(b, X)) === 'not_poster');
  check('unknown bounty', (await claim('00000000-0000-4000-8000-00000000dead')) === 'bounty_not_found');
  check('honor bounty', (await claim((await bounty({ is_for_honor: true })).b)) === 'is_for_honor');
  check('not open', (await claim((await bounty({ status: 'cancelled' })).b)) === 'bounty_not_open');
  const ref = (await bounty()).b;
  await db.query(`INSERT INTO bounty_owner_refund_claims VALUES ($1)`, [ref]);
  check('owner refund in progress', (await claim(ref)) === 'owner_refund_in_progress');
  check('version must be 2 or 3', (await errorOf(`SELECT fn_claim_stripe_funding($1,$2,1)`, [b, P]))?.code === '22023');
  const direct = await errorOf(`UPDATE bounties SET payment_architecture_version=2 WHERE id=$1`, [b]);
  check('a direct version change is still refused', direct?.message === 'bounty_payment_architecture_version_is_immutable', direct);
  const c = (await bounty()).b;
  await claim(c);
  const back = await errorOf(`UPDATE bounties SET payment_architecture_version=1 WHERE id=$1`, [c]);
  check('a claimed bounty cannot go back to the wallet', back?.message === 'bounty_payment_architecture_version_is_immutable', back);
  await db.exec('BEGIN');
  await claim((await bounty()).b);
  const leak = await errorOf(`UPDATE bounties SET payment_architecture_version=2 WHERE id=$1`, [b]);
  await db.exec('ROLLBACK');
  check("one claim does not open other bounties in the same transaction", !!leak, leak);
  for (const role of ['anon', 'authenticated']) {
    const g = await one(`SELECT has_function_privilege($1,'public.fn_claim_stripe_funding(uuid,uuid,integer)','EXECUTE') c, has_function_privilege($1,'public.fn_bounty_has_card_payment(uuid)','EXECUTE') h`, [role]);
    check(`${role} cannot call the new functions`, !g.c && !g.h, g);
  }
}

console.log('\n=== rollback ===');
await db.exec(ROLLBACK);
check('rollback removes the new functions', (await one(`SELECT to_regproc('public.fn_claim_stripe_funding') r`)).r === null);
{
  const { b, r } = await bounty();
  const before = await balance();
  check('wallet hires still work after rollback', !(await hire(r)) && before - (await balance()) === 25 && (await escrows(b)) === 1);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
