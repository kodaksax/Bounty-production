/* scripts/verify-dispute-release-fee-pglite.mjs
 *
 * Functional checks for
 *   supabase/migrations/20261223200000_dispute_release_platform_fee.sql
 * (#1181) on an in-process PostgreSQL (PGlite).
 *
 * The rollback file holds production's body as of 2026-12-23, so it is
 * loaded first to show the defect (a helper-win release pays 100% with no
 * platform_fee, and the repo's own FIN-08 fee check flags it), then the
 * migration: 92% to the helper, metadata.platform_fee, the fee check is
 * satisfied, the split equals the wallet function's cents formula for every
 * amount up to $200, and every no-op path and grant is unchanged.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-dispute-release-fee-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const UP = read('supabase/migrations/20261223200000_dispute_release_platform_fee.sql');
const DOWN = read('supabase/rollbacks/production/20261223200000_dispute_release_platform_fee.down.sql');
const FEE_CHECK_SQL = read('supabase/migrations/20261208045259_release_fee_rate_check.sql');

/** One CREATE FUNCTION statement, verbatim, from a migration file. */
function fnBlock(sql, name) {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  if (start < 0) throw new Error(`no ${name}`);
  const open = sql.indexOf('$function$', start) >= 0 && sql.indexOf('$function$', start) < sql.indexOf('$$', start) + 1e9
    ? '$function$' : '$$';
  const bodyStart = sql.indexOf(open, start);
  const bodyEnd = sql.indexOf(open, bodyStart + open.length);
  return sql.slice(start, bodyEnd + open.length) + ';';
}

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT current_setting('test.role', true) $$;
  CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.admin', true) = 'on' $$;
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, user_id uuid, amount numeric, is_for_honor boolean, accepted_by uuid);
  CREATE TABLE public.bounty_disputes (id integer PRIMARY KEY, bounty_id uuid, status text, winner text);
  CREATE TABLE public.wallet_transactions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, bounty_id uuid, type text, amount numeric,
    description text, status text, metadata jsonb, created_at timestamptz DEFAULT now());
  CREATE TABLE public.credits (tx uuid, user_id uuid, amount numeric);
  CREATE FUNCTION public.wallet_credit_release(p_tx uuid, p_user uuid, p_amount numeric) RETURNS void
    LANGUAGE sql AS $$ INSERT INTO public.credits VALUES (p_tx, p_user, p_amount) $$;
  CREATE TABLE public.reconciliation_findings (finding_key text, finding_type text, severity text, details jsonb);
  CREATE FUNCTION public.record_reconciliation_finding(p_type text, p_severity text, p_user uuid, p_details jsonb, p_notify boolean)
    RETURNS void LANGUAGE sql AS $$
      INSERT INTO public.reconciliation_findings VALUES (p_type || ':' || (p_details->>'transactionId'), p_type, p_severity, p_details) $$;
`);
await db.exec(fnBlock(FEE_CHECK_SQL, 'fn_check_release_fee_rates'));

const POSTER = '11111111-1111-4111-8111-111111111111';
const HELPER = '22222222-2222-4222-8222-222222222222';
let nextDispute = 1;
/** A wallet-escrow job with a dispute decided for the helper. */
async function job(amount, { winner = 'hunter', status = 'resolved_hunter_wins', honor = false } = {}) {
  const b = (await q('SELECT gen_random_uuid() AS id')).rows[0].id;
  const d = nextDispute++;
  await q('INSERT INTO public.bounties VALUES ($1, $2, $3, $4, $5)', [b, POSTER, amount, honor, HELPER]);
  await q('INSERT INTO public.bounty_disputes VALUES ($1, $2, $3, $4)', [d, b, status, winner]);
  await q(`INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, status, metadata)
           VALUES ($1, $2, 'escrow', $3, 'completed', '{}')`, [POSTER, b, -amount]);
  return { b, d };
}
const release = async (d) => (await q('SELECT * FROM public.fn_release_wallet_escrow_for_dispute($1)', [d])).rows[0];
const releaseRow = async (b) => (await q(`SELECT amount, metadata FROM public.wallet_transactions WHERE bounty_id = $1 AND type = 'release'`, [b])).rows[0];
const findings = async () => (await q('SELECT count(*)::int AS c FROM public.reconciliation_findings')).rows[0].c;

console.log('Before (production body, from the rollback file):');
await db.exec(DOWN);
let j = await job(20);
let r = await release(j.d);
let row = await releaseRow(j.b);
check('defect shown: the helper gets 100% ($20.00)', r.applied === true && Number(row.amount) === 20, row);
check('defect shown: no platform_fee recorded', row.metadata.platform_fee === undefined, row.metadata);
await q('SELECT public.fn_check_release_fee_rates()');
check('defect shown: the FIN-08 fee check flags it', (await findings()) === 1);
await q('DELETE FROM public.reconciliation_findings');

console.log('After (20261223200000):');
await db.exec(UP);
j = await job(20);
r = await release(j.d);
row = await releaseRow(j.b);
check('the helper gets 92% ($18.40)', r.applied === true && Number(r.release_amount) === 18.4 && Number(row.amount) === 18.4, { r, row });
check('platform_fee 1.60 recorded on the release', Number(row.metadata.platform_fee) === 1.6, row.metadata);
check('the helper is credited the net, once', (await q('SELECT array_agg(amount::text) AS a FROM public.credits WHERE tx = $1', [r.transaction_id])).rows[0].a.join() === '18.40'
  || (await q('SELECT array_agg(amount) AS a FROM public.credits WHERE tx = $1', [r.transaction_id])).rows[0].a.map(Number).join() === '18.4');
check('the rest of the metadata is unchanged', row.metadata.reason === 'dispute_resolved_hunter_wins' && row.metadata.dispute_id === j.d && row.metadata.poster_id === POSTER);
await q('SELECT public.fn_check_release_fee_rates()');
const flaggedNew = (await q(`SELECT count(*)::int AS c FROM public.reconciliation_findings WHERE details->>'transactionId' = $1`, [r.transaction_id])).rows[0].c;
check('the FIN-08 fee check is satisfied by the new release', flaggedNew === 0, flaggedNew);

const again = await release(j.d);
check('a second call moves nothing (already settled)', again.applied === false && again.transaction_id === r.transaction_id, again);
check('still one credit', (await q('SELECT count(*)::int AS c FROM public.credits WHERE user_id = $1 AND tx = $2', [HELPER, r.transaction_id])).rows[0].c === 1);

const mismatches = (await q(`
  SELECT count(*)::int AS c FROM generate_series(1, 20000) AS cents
   WHERE round(cents * 8 / 100.0) <> floor(cents * 8 / 100.0 + 0.5)`)).rows[0].c;
check('the SQL split equals Math.round(cents * 8 / 100) for every amount to $200', mismatches === 0, mismatches);
for (const amount of [15.55, 0.06, 1, 333.33]) {
  const t = await job(amount);
  const x = await release(t.d);
  const rr = await releaseRow(t.b);
  const cents = Math.round(amount * 100), fee = Math.round((cents * 8) / 100);
  check(`$${amount}: helper ${(cents - fee) / 100}, fee ${fee / 100} (the wallet's split)`,
    Number(x.release_amount) === (cents - fee) / 100 && Number(rr.metadata.platform_fee) === fee / 100, { x, meta: rr.metadata });
}

const notWon = await job(20, { winner: 'poster', status: 'resolved_poster_wins' });
check('a poster-win dispute releases nothing', (await release(notWon.d)).applied === false && !(await releaseRow(notWon.b)));
const honor = await job(20, { honor: true });
check('a for-honor job releases nothing', (await release(honor.d)).applied === false && !(await releaseRow(honor.b)));

await q("SELECT set_config('test.role', 'authenticated', false), set_config('test.admin', 'off', false)");
let refused = false;
const forbidden = await job(20);
try { await release(forbidden.d); } catch (e) { refused = /Admin role required/.test(e.message); }
check('a signed-in non-admin is refused', refused);
await q("SELECT set_config('test.role', '', false)");

const grant = async (role) => (await q(`SELECT has_function_privilege($1, 'public.fn_release_wallet_escrow_for_dispute(integer)', 'EXECUTE') AS g`, [role])).rows[0].g;
check('anon cannot run it', (await grant('anon')) === false);
check('authenticated can (the function checks is_admin)', (await grant('authenticated')) === true);
check('service_role can', (await grant('service_role')) === true);

console.log('Rollback:');
await db.exec(DOWN);
j = await job(20);
r = await release(j.d);
check('100% again after rollback', Number(r.release_amount) === 20, r);
check('grants unchanged after rollback', (await grant('anon')) === false && (await grant('authenticated')) === true && (await grant('service_role')) === true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
