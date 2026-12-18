#!/usr/bin/env node
/* scripts/verify-account-deletion-gate-pglite.mjs
 *
 * Deleting an account (#1163), on an in-process PostgreSQL (PGlite), for
 *   20261216120000_account_deletion_gate.sql
 *
 * Runs the rollback first, which is the trigger as it was, to show what used
 * to happen to a job and its money. Then the migration: each reason to refuse
 * on its own, the cases that must not refuse, the check inside the delete
 * itself, and that a failing step no longer leaves half a deletion behind.
 *
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-account-deletion-gate-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8').replace(/\r\n/g, '\n');
const NAME = '20261216120000_account_deletion_gate';
const migration = read(`supabase/migrations/${NAME}.sql`);
const rollback = (env) => read(`supabase/rollbacks/${env}/${NAME}.down.sql`);
// The rule that already refuses to delete a job while money is held on it.
const heldRule = read('supabase/migrations/20261012120100_admin_financial_action_guards.sql')
  .match(/CREATE OR REPLACE FUNCTION public\.fn_bounty_unsettled_escrow_reason[\s\S]*?\n\$\$;/)[0];

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const POSTER = id(1);
const HELPER = id(2);
const OTHER = id(3);
const JOB = id(101);

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n       got ${JSON.stringify(detail)}`}`);
};

const SCHEMA = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE TYPE public.wallet_tx_type_enum AS ENUM ('deposit', 'escrow', 'release', 'refund', 'withdrawal');
  CREATE TYPE public.wallet_tx_status_enum AS ENUM ('pending', 'completed', 'failed');
  CREATE TABLE auth.users (id uuid PRIMARY KEY);
  CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    balance numeric(12,2) DEFAULT 0, withdrawable_balance numeric(12,2) DEFAULT 0);
  CREATE TABLE public.bounties (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text, amount numeric, status text,
    poster_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL, user_id uuid, accepted_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    former_poster_id uuid, created_at timestamptz DEFAULT now(), updated_at timestamptz);
  CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    type public.wallet_tx_type_enum, amount numeric, bounty_id uuid, description text, status public.wallet_tx_status_enum, created_at timestamptz DEFAULT now(), updated_at timestamptz);
  CREATE TABLE public.bounty_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, status text, stripe_charge_id text, created_at timestamptz DEFAULT now());
  CREATE TABLE public.bounty_v3_funding (bounty_id uuid, state text, last_error_code text, captured_at timestamptz, stripe_charge_id text);
  CREATE TABLE public.bounty_disputes (id serial PRIMARY KEY, bounty_id uuid, initiator_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE, respondent_id uuid, status text);
  CREATE TABLE public.bounty_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL, status text DEFAULT 'pending', updated_at timestamptz);
  CREATE TABLE public.notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);
  CREATE TABLE public.push_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);
  ${heldRule}
  CREATE FUNCTION public.handle_user_deletion_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN OLD; END; $$;
  CREATE TRIGGER trigger_user_deletion_cleanup BEFORE DELETE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.handle_user_deletion_cleanup();
`;

async function world({ old = false } = {}) {
  const db = await PGlite.create();
  await db.exec(SCHEMA);
  if (old) {
    // The rollback drops the new function, so it has to exist first.
    await db.exec(migration);
    await db.exec(rollback('production'));
  } else {
    await db.exec(migration);
    await db.exec(migration);
  }
  await db.exec(`INSERT INTO auth.users VALUES ('${POSTER}'), ('${HELPER}'), ('${OTHER}');
                 INSERT INTO public.profiles (id) VALUES ('${POSTER}'), ('${HELPER}'), ('${OTHER}');`);
  const rows = async (sql, p) => (await db.query(sql, p)).rows;
  return {
    db,
    rows,
    run: (sql) => db.exec(sql),
    job: (status, { helper = null, title = 'Move a couch', amount = 40, jobId = JOB } = {}) =>
      db.query(`INSERT INTO public.bounties (id, title, amount, status, poster_id, user_id, accepted_by) VALUES ($1, $2, $3, $4, $5, $5, $6)`, [jobId, title, amount, status, POSTER, helper]),
    escrow: (status = 'completed', jobId = JOB) =>
      db.query(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id, status) VALUES ($1, 'escrow', -40, $2, $3::public.wallet_tx_status_enum)`, [POSTER, jobId, status]),
    blockers: async (who) => (await rows(`SELECT public.fn_account_deletion_blockers($1) AS b`, [who]))[0].b,
    remove: async (who) => {
      try {
        await db.query(`DELETE FROM auth.users WHERE id = $1`, [who]);
        return { gone: true };
      } catch (e) {
        return { gone: false, error: e.message };
      }
    },
    exists: async (who) => (await rows(`SELECT 1 FROM public.profiles WHERE id = $1`, [who])).length === 1,
  };
}
const codes = (b) => b.reasons.map((r) => r.code);

console.log('== before');
{
  const w = await world({ old: true });
  await w.job('in_progress', { helper: HELPER });
  await w.escrow();
  await w.run(`UPDATE public.profiles SET balance = 25, withdrawable_balance = 25 WHERE id = '${POSTER}'`);
  const r = await w.remove(POSTER);
  const job = (await w.rows(`SELECT status, accepted_by FROM public.bounties`))[0];
  const ledger = await w.rows(`SELECT type::text, user_id FROM public.wallet_transactions`);
  check('before: a poster could leave in the middle of a paid job', r.gone, r);
  check("before: the helper's job was archived under them", job.status === 'archived' && job.accepted_by === HELPER, job);
  check('before: the escrow was left with no owner, refund or release', ledger.length === 1 && ledger[0].type === 'escrow' && ledger[0].user_id === null, ledger);
  await w.db.close();
}
{
  const w = await world({ old: true });
  await w.job('open');
  await w.run(`ALTER TABLE public.bounty_requests RENAME COLUMN hunter_id TO helper_id`);
  const r = await w.remove(POSTER);
  const job = (await w.rows(`SELECT status, former_poster_id FROM public.bounties`))[0];
  check('before: when one step failed all were undone, and the account went anyway', r.gone && job.status === 'open' && job.former_poster_id === null, { r, job });
  await w.db.close();
}

console.log('\n== what has to be settled first');
const CASES = [
  ['a job in progress they posted', POSTER, async (w) => w.job('in_progress', { helper: HELPER }), { code: 'job_as_poster', count: 1, titles: ['Move a couch'] }],
  ['a job they are working on', HELPER, async (w) => w.job('in_progress', { helper: HELPER }), { code: 'job_as_helper', count: 1, titles: ['Move a couch'] }],
  ['a cancellation waiting for an answer', HELPER, async (w) => w.job('cancellation_requested', { helper: HELPER }), { code: 'job_as_helper', count: 1, titles: ['Move a couch'] }],
  ['wallet escrow nobody settled, on an archived job', POSTER, async (w) => { await w.job('archived'); await w.escrow(); }, { code: 'money_held', count: 1, amount: 40, titles: ['Move a couch'] }],
  ['a pending escrow, which nothing writes today', POSTER, async (w) => { await w.job('open'); await w.escrow('pending'); }, { code: 'money_held', count: 1, amount: 40, titles: ['Move a couch'] }],
  ['a card payment still held', POSTER, async (w) => { await w.job('cancelled'); await w.run(`INSERT INTO public.bounty_payments (bounty_id, status) VALUES ('${JOB}', 'captured')`); }, { code: 'money_held', count: 1, amount: 40, titles: ['Move a couch'] }],
  ['an open dispute they did not start', HELPER, async (w) => { await w.job('completed', { helper: HELPER }); await w.run(`INSERT INTO public.bounty_disputes (bounty_id, initiator_id, respondent_id, status) VALUES ('${JOB}', '${POSTER}', '${HELPER}', 'under_review')`); }, { code: 'open_dispute', count: 1, titles: ['Move a couch'] }],
  ['a withdrawal on its way', HELPER, async (w) => w.run(`INSERT INTO public.wallet_transactions (user_id, type, amount, status) VALUES ('${HELPER}', 'withdrawal', -30, 'pending')`), { code: 'withdrawal_pending', count: 1, amount: 30 }],
  ['money in the wallet', HELPER, async (w) => w.run(`UPDATE public.profiles SET balance = 12.5, withdrawable_balance = 2.5 WHERE id = '${HELPER}'`), { code: 'balance', amount: 12.5, withdrawable: 2.5 }],
  ['a wallet below zero', POSTER, async (w) => w.run(`UPDATE public.profiles SET balance = -5 WHERE id = '${POSTER}'`), { code: 'balance_owed', amount: 5 }],
];
for (const [label, who, arrange, want] of CASES) {
  const w = await world();
  await arrange(w);
  const found = await w.blockers(who);
  const sorted = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))));
  const r = await w.remove(who);
  check(`${label}: says ${want.code}, once, and the delete is refused`,
    found.reasons.length === 1 && sorted(found.reasons[0]) === sorted(want) && !r.gone && r.error.includes(`account_deletion_blocked: ${want.code}`) && (await w.exists(who)),
    { found, r });
  await w.db.close();
}

console.log('\n== what does not stand in the way');
{
  const w = await world();
  await w.job('open');
  await w.run(`INSERT INTO public.bounty_requests (bounty_id, hunter_id) VALUES ('${JOB}', '${HELPER}')`);
  await w.run(`UPDATE public.profiles SET balance = 0.34 WHERE id = '${POSTER}'`);
  const found = await w.blockers(POSTER);
  check('an open job and 34 cents: nothing to settle, both said up front', found.reasons.length === 0 && found.open_jobs === 1 && Number(found.given_up) === 0.34, found);
  check('the helper is told how many offers they have waiting', (await w.blockers(HELPER)).pending_offers === 1);
  check('the delete goes through', (await w.remove(POSTER)).gone);
  const job = (await w.rows(`SELECT status, poster_id, former_poster_id FROM public.bounties`))[0];
  check('the job is taken down and still says whose it was', job.status === 'archived' && job.poster_id === null && job.former_poster_id === POSTER, job);
  check('then the helper can leave too, and their offer is closed',
    (await w.remove(HELPER)).gone && (await w.rows(`SELECT status FROM public.bounty_requests`))[0].status === 'rejected');
  await w.db.close();
}
{
  const w = await world();
  await w.job('completed', { helper: HELPER });
  await w.escrow();
  await w.run(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id, status) VALUES ('${HELPER}', 'release', 36.8, '${JOB}', 'completed');
               INSERT INTO public.bounty_disputes (bounty_id, initiator_id, respondent_id, status) VALUES ('${JOB}', '${POSTER}', '${HELPER}', 'resolved_hunter_wins');
               INSERT INTO public.wallet_transactions (user_id, type, amount, status) VALUES ('${HELPER}', 'withdrawal', -36.8, 'completed')`);
  check('a finished, paid, decided and withdrawn job holds nobody back', codes(await w.blockers(POSTER)).length === 0 && codes(await w.blockers(HELPER)).length === 0);
  await w.job('cancelled', { jobId: id(102) });
  await w.run(`INSERT INTO public.bounty_payments (bounty_id, status) VALUES ('${id(102)}', 'refund_pending')`);
  check('nor does a refund Stripe already accepted', codes(await w.blockers(POSTER)).length === 0, await w.blockers(POSTER));
  check('somebody with nothing at all', JSON.stringify(await w.blockers(OTHER)) === JSON.stringify({ given_up: 0, reasons: [], open_jobs: 0, pending_offers: 0 }) || codes(await w.blockers(OTHER)).length === 0);
  await w.db.close();
}

console.log('\n== several things at once');
{
  const w = await world();
  await w.job('in_progress', { helper: HELPER });
  await w.escrow();
  for (let i = 0; i < 4; i++) await w.job('in_progress', { helper: HELPER, jobId: id(110 + i), title: i === 0 ? '   ' : `Job ${i}` });
  await w.run(`UPDATE public.profiles SET balance = 9 WHERE id = '${POSTER}'`);
  const found = await w.blockers(POSTER);
  check('a job in progress is not also listed as held money; most urgent first', JSON.stringify(codes(found)) === JSON.stringify(['job_as_poster', 'balance']), codes(found));
  check('five jobs are counted, at most three are named, none is blank', found.reasons[0].count === 5 && found.reasons[0].titles.length === 3 && found.reasons[0].titles.every((t) => t.trim()), found.reasons[0]);
  await w.db.close();
}

console.log('\n== inside the delete');
{
  const w = await world();
  await w.job('open');
  const clear = await w.blockers(HELPER);
  // Hired between the check and the delete.
  await w.run(`UPDATE public.bounties SET status = 'in_progress', accepted_by = '${HELPER}'`);
  const r = await w.remove(HELPER);
  check('being hired after the check still stops it', clear.reasons.length === 0 && !r.gone && (await w.exists(HELPER)), r);
  const both = await w.db.exec(`BEGIN; SET LOCAL app.account_deletion_override = 'on'; DELETE FROM auth.users WHERE id = '${HELPER}'; COMMIT;`).then(() => true, (e) => e.message);
  const job = (await w.rows(`SELECT status, accepted_by FROM public.bounties`))[0];
  check('support can override it, and the job goes back on the board', both === true && job.status === 'open' && job.accepted_by === null, { both, job });
  check('the override ends with that transaction', !(await (async () => { await w.run(`UPDATE public.profiles SET balance = 50 WHERE id = '${POSTER}'`); return w.remove(POSTER); })()).gone);
  await w.db.close();
}
{
  const w = await world();
  await w.job('open');
  await w.run(`ALTER TABLE public.bounty_requests RENAME COLUMN status TO state`);
  const r = await w.remove(POSTER);
  check('when a step fails the account stays, instead of half going', !r.gone && (await w.exists(POSTER)) && (await w.rows(`SELECT status FROM public.bounties`))[0].status === 'open', r);
  await w.db.close();
}

console.log('\n== who may ask, and rollback');
{
  const w = await world();
  const can = (await w.rows(`SELECT has_function_privilege('anon', 'public.fn_account_deletion_blockers(uuid)', 'EXECUTE') AS anon,
      has_function_privilege('authenticated', 'public.fn_account_deletion_blockers(uuid)', 'EXECUTE') AS signed_in,
      has_function_privilege('service_role', 'public.fn_account_deletion_blockers(uuid)', 'EXECUTE') AS server`))[0];
  check("only the server can look up somebody's jobs and balance", !can.anon && !can.signed_in && can.server, can);
  for (const env of ['production', 'staging']) {
    await w.db.exec(rollback(env));
    check(`rollback (${env}) runs and removes the check`, (await w.rows(`SELECT to_regprocedure('public.fn_account_deletion_blockers(uuid)') IS NULL AS gone`))[0].gone);
    await w.db.exec(migration);
  }
  await w.db.close();
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
