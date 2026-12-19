#!/usr/bin/env node
/* scripts/verify-stranded-money-pglite.mjs
 *
 * Money left on a finished job (#1164, #1163), on an in-process PostgreSQL
 * (PGlite), for
 *   20261216130000_stranded_money_findings.sql
 *
 * Which jobs are reported and which are not, one open finding per job however
 * often the check runs, the finding closing by itself once the money is
 * settled (and opening again if it comes back), who may call it, and rollback.
 * The functions around it are the repo's own, not stand-ins.
 *
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-stranded-money-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8').replace(/\r\n/g, '\n');
const NAME = '20261216130000_stranded_money_findings';
const migration = read(`supabase/migrations/${NAME}.sql`);
const grab = (file, name) => {
  const m = read(`supabase/migrations/${file}`).match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?\\n(\\$\\w*\\$);`));
  if (!m) throw new Error(`${name} not found in ${file}`);
  return m[0];
};

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n       got ${JSON.stringify(detail)}`}`);
};
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [POSTER, HELPER, TESTER] = [1, 2, 3].map(id);

const db = await PGlite.create();
const rows = async (sql, p) => (await db.query(sql, p)).rows;
await db.exec(`
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE TYPE public.wallet_tx_type_enum AS ENUM ('escrow', 'release', 'refund', 'withdrawal');
  CREATE TYPE public.wallet_tx_status_enum AS ENUM ('pending', 'completed', 'failed');
  CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_internal boolean DEFAULT false);
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, title text, amount numeric, status text, poster_id uuid, user_id uuid, former_poster_id uuid, accepted_by uuid,
    is_test boolean DEFAULT false, updated_at timestamptz DEFAULT now() - interval '2 days');
  CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, type public.wallet_tx_type_enum, amount numeric, bounty_id uuid,
    status public.wallet_tx_status_enum DEFAULT 'completed', stripe_payout_status text, stripe_payout_id text, created_at timestamptz DEFAULT now());
  CREATE TABLE public.bounty_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, status text, stripe_charge_id text, created_at timestamptz DEFAULT now());
  CREATE TABLE public.bounty_v3_funding (bounty_id uuid, state text, last_error_code text, captured_at timestamptz, stripe_charge_id text);
  CREATE TABLE public.reconciliation_findings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), finding_type text, severity text CHECK (severity IN ('info', 'warning', 'critical')),
    user_id uuid, details jsonb, auto_repaired boolean, finding_key text, first_seen_at timestamptz, last_seen_at timestamptz, occurrence_count int, category text DEFAULT 'money',
    resolved_at timestamptz, auto_resolved_at timestamptz, resolved_by uuid, resolution text);
  CREATE UNIQUE INDEX uq_open_finding ON public.reconciliation_findings (finding_key) WHERE resolved_at IS NULL AND finding_key IS NOT NULL;
  ${grab('20261012120100_admin_financial_action_guards.sql', 'fn_bounty_unsettled_escrow_reason')}
  ${grab('20261208045259_release_fee_rate_check.sql', 'fn_reconciliation_finding_key')}
  ${grab('20260901140000_reconciliation_finding_identity.sql', 'record_reconciliation_finding')}
  ${grab('20261208043834_reconciliation_findings_lifecycle.sql', 'fn_resolve_settled_findings')}
  INSERT INTO public.profiles VALUES ('${POSTER}', false), ('${HELPER}', false), ('${TESTER}', true);
`);
await db.exec(migration);
await db.exec(migration);

let n = 100;
async function job(status, { money, poster = POSTER, ...over } = {}) {
  const jobId = id(++n);
  const b = { title: `Job ${n}`, amount: 40, accepted_by: HELPER, is_test: false, ago: '2 days', ...over };
  await db.query(
    `INSERT INTO public.bounties (id, title, amount, status, poster_id, user_id, former_poster_id, accepted_by, is_test, updated_at) VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, now() - $9::interval)`,
    [jobId, b.title, b.amount, status, poster, b.former ?? null, b.accepted_by, b.is_test, b.ago]
  );
  if (['escrow', 'released', 'refunded'].includes(money)) await db.query(`INSERT INTO public.wallet_transactions (type, amount, bounty_id) VALUES ('escrow', -40, $1)`, [jobId]);
  if (money === 'released') await db.query(`INSERT INTO public.wallet_transactions (type, amount, bounty_id) VALUES ('release', 36.8, $1)`, [jobId]);
  if (money === 'refunded') await db.query(`INSERT INTO public.wallet_transactions (type, amount, bounty_id) VALUES ('refund', 40, $1)`, [jobId]);
  if (money?.startsWith('card:')) await db.query(`INSERT INTO public.bounty_payments (bounty_id, status) VALUES ($1, $2)`, [jobId, money.slice(5)]);
  return jobId;
}
const held = async () => rows(`SELECT * FROM public.fn_money_held_on_closed_jobs()`);

console.log('== which jobs');
{
  const want = {
    'done, never released': await job('completed', { money: 'escrow' }),
    'cancelled, never returned': await job('cancelled', { money: 'escrow' }),
    'archived when the poster left': await job('archived', { money: 'escrow', poster: null, former: POSTER }),
    'deleted with a card payment still held': await job('deleted', { money: 'card:captured' }),
    'one of our own test jobs': await job('cancelled', { money: 'escrow', poster: TESTER }),
  };
  const not = {
    'done and paid': await job('completed', { money: 'released' }),
    'cancelled and returned': await job('cancelled', { money: 'refunded' }),
    'still in progress': await job('in_progress', { money: 'escrow' }),
    'still open, paid for when posted': await job('open', { money: 'escrow' }),
    'cancelled a minute ago': await job('cancelled', { money: 'escrow', ago: '1 minute' }),
    'finished, never had money': await job('completed'),
    'a refund on its way (its own check)': await job('cancelled', { money: 'card:refund_pending' }),
    'a release on its way (its own check)': await job('completed', { money: 'card:release_pending' }),
    'a card payment returned': await job('cancelled', { money: 'card:refunded' }),
  };
  const found = new Map((await held()).map((r) => [r.bounty_id, r]));
  for (const [name, jobId] of Object.entries(want)) check(`reported: ${name}`, found.has(jobId));
  for (const [name, jobId] of Object.entries(not)) check(`not reported: ${name}`, !found.has(jobId), found.get(jobId));
  check('still says whose it was after the poster left', found.get(want['archived when the poster left']).poster_id === POSTER);
  check('marks our own test jobs', found.get(want['one of our own test jobs']).is_internal === true && found.get(want['done, never released']).is_internal === false);
  check('names the reason', found.get(want['deleted with a card payment still held']).reason === 'stripe_payment_captured');
}

console.log('\n== one finding per job, closed when it is settled');
{
  const jobId = await job('cancelled', { money: 'escrow' });
  const file = (type, details) => db.query(`SELECT public.record_reconciliation_finding($1, 'WARNING', NULL, $2::jsonb)`, [type, JSON.stringify(details)]);
  const open = async (type) => rows(`SELECT * FROM public.reconciliation_findings WHERE finding_type = $1 AND resolved_at IS NULL`, [type]);
  for (let i = 0; i < 3; i++) await file('money_held_on_closed_job', { bountyId: jobId, amount: 40 });
  await file('refund_not_recorded', { bountyId: jobId });
  await file('card_release_unconfirmed', { bountyId: jobId, transferId: 'tr_1' });
  await file('card_release_confirmed_from_stripe', { bountyId: jobId, transferId: 'tr_1' });
  const first = await open('money_held_on_closed_job');
  check('three runs, one finding, seen three times', first.length === 1 && first[0].occurrence_count === 3, first);
  check('each kind has its own', (await rows(`SELECT finding_key FROM public.reconciliation_findings`)).every((r) => r.finding_key));

  await db.query(`SELECT public.fn_resolve_settled_findings()`);
  check('stays open while the money is held', (await open('money_held_on_closed_job')).length === 1);
  await db.query(`INSERT INTO public.wallet_transactions (type, amount, bounty_id) VALUES ('refund', 40, $1)`, [jobId]);
  const closed = (await rows(`SELECT public.fn_resolve_settled_findings() AS n`))[0].n;
  const after = (await rows(`SELECT * FROM public.reconciliation_findings WHERE finding_type = 'money_held_on_closed_job'`))[0];
  check('closes by itself once it is returned, and says why', closed === 3 && after.resolved_at !== null && after.resolved_by === null && after.resolution.includes(jobId), { closed, after });
  check('a confirmed release is a record, not something to settle', (await open('card_release_confirmed_from_stripe')).length === 1);
  check('running again closes nothing more', (await rows(`SELECT public.fn_resolve_settled_findings() AS n`))[0].n === 0);

  await db.query(`DELETE FROM public.wallet_transactions WHERE bounty_id = $1 AND type = 'refund'`, [jobId]);
  await file('money_held_on_closed_job', { bountyId: jobId, amount: 40 });
  check('opens a new one if it comes back', (await open('money_held_on_closed_job')).length === 1);
}
{
  // What the function already did must still work.
  const tx = (await rows(`INSERT INTO public.wallet_transactions (type, amount, status, stripe_payout_status, stripe_payout_id) VALUES ('withdrawal', -20, 'completed', 'paid', 'po_1') RETURNING id`))[0].id;
  await db.query(`SELECT public.record_reconciliation_finding('stuck_pending_withdrawal', 'CRITICAL', NULL, $1::jsonb)`, [JSON.stringify({ transactionId: tx })]);
  check('withdrawal findings still close as before', (await rows(`SELECT public.fn_resolve_settled_findings() AS n`))[0].n === 1);
}

console.log('\n== who may ask, and rollback');
{
  const can = (await rows(`SELECT has_function_privilege('anon', 'public.fn_money_held_on_closed_jobs(interval)', 'EXECUTE') AS a,
    has_function_privilege('authenticated', 'public.fn_money_held_on_closed_jobs(interval)', 'EXECUTE') AS b,
    has_function_privilege('service_role', 'public.fn_money_held_on_closed_jobs(interval)', 'EXECUTE') AS c`))[0];
  check('server only', !can.a && !can.b && can.c, can);
  for (const env of ['production', 'staging']) {
    await db.exec(read(`supabase/rollbacks/${env}/${NAME}.down.sql`));
    const gone = (await rows(`SELECT to_regprocedure('public.fn_money_held_on_closed_jobs(interval)') IS NULL AS gone, public.fn_reconciliation_finding_key('money_held_on_closed_job', '{"bountyId":"x"}') AS key,
      public.fn_reconciliation_finding_key('release_fee_rate_mismatch', '{"transactionId":"t"}') AS fee`))[0];
    check(`rollback (${env}) restores the previous functions`, gone.gone && gone.key === null && gone.fee === 'release_fee_rate_mismatch:t', gone);
    await db.exec(migration);
  }
}

await db.close();
console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
