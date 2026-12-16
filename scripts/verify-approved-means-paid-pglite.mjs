#!/usr/bin/env node
/* scripts/verify-approved-means-paid-pglite.mjs
 *
 * Approved means paid, and paid means finished (#1182, #1221), on an in-process
 * PostgreSQL (PGlite), for
 *   20261216170000_approved_means_paid.sql
 *
 * Who can mark what approved on each payment rail, next to the repo's own
 * submission guard; and which paid jobs the sweep closes, which it leaves to a
 * person, and that it moves no money.
 *
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-approved-means-paid-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, 'supabase', p), 'utf8').replace(/\r\n/g, '\n');
const NAME = '20261216170000_approved_means_paid';
const migration = read(`migrations/${NAME}.sql`);
const grab = (file, name) => {
  const sql = read(`migrations/${file}`);
  const a = sql.lastIndexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  const tag = /\bAS\s+(\$[a-zA-Z_]*\$)/.exec(sql.slice(a));
  const end = sql.indexOf(tag[1], a + tag.index + tag[0].length) + tag[1].length;
  return sql.slice(a, sql.indexOf(';', end - 1) + 1);
};

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n       got ${JSON.stringify(detail)}`}`);
};
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [POSTER, HELPER, ADMIN] = [1, 2, 3].map(id);

const db = await PGlite.create();
const rows = async (sql, p) => (await db.query(sql, p)).rows;
await db.exec(`
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
  CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT jsonb_build_object('app_metadata', jsonb_build_object('role', CASE WHEN auth.uid() = '${ADMIN}' THEN 'admin' ELSE 'user' END)) $$;
  CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT COALESCE(auth.uid() = '${ADMIN}', false) $$;
  CREATE SCHEMA cron;
  CREATE TABLE cron.job (jobid serial, jobname text, schedule text, command text);
  CREATE FUNCTION cron.schedule(text, text, text) RETURNS int LANGUAGE sql AS $$ INSERT INTO cron.job (jobname, schedule, command) VALUES ($1, $2, $3) RETURNING jobid $$;
  CREATE FUNCTION cron.unschedule(int) RETURNS boolean LANGUAGE sql AS $$ DELETE FROM cron.job WHERE jobid = $1 RETURNING true $$;
  CREATE TABLE public.job_health_expectations (job_name text PRIMARY KEY, max_silence interval, description text);
  CREATE TABLE public.heartbeats (job text);
  CREATE FUNCTION public.record_job_heartbeat(text) RETURNS void LANGUAGE sql AS $$ INSERT INTO public.heartbeats VALUES ($1) $$;
  CREATE TYPE public.wallet_tx_type_enum AS ENUM ('escrow', 'release', 'refund');
  CREATE TYPE public.wallet_tx_status_enum AS ENUM ('pending', 'completed', 'failed');
  CREATE TYPE public.bounty_status_enum AS ENUM ('open', 'in_progress', 'completed', 'archived', 'deleted', 'cancelled', 'cancellation_requested');
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, status public.bounty_status_enum, poster_id uuid, user_id uuid, accepted_by uuid, is_for_honor boolean DEFAULT false,
    payment_architecture_version int DEFAULT 1, completed_at timestamptz);
  CREATE TABLE public.completion_submissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, status text DEFAULT 'pending', message text, proof_items jsonb,
    poster_feedback text, revision_count int DEFAULT 0, submitted_at timestamptz DEFAULT now(), reviewed_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
  CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, type public.wallet_tx_type_enum, amount numeric, bounty_id uuid,
    status public.wallet_tx_status_enum DEFAULT 'completed', created_at timestamptz DEFAULT now(), completed_at timestamptz);
  CREATE TABLE public.bounty_payments (bounty_id uuid, status text, stripe_transfer_id text);
  CREATE TABLE public.bounty_disputes (id serial, bounty_id uuid, status text);
  GRANT SELECT, UPDATE ON public.completion_submissions TO authenticated;
  GRANT ALL ON public.completion_submissions TO service_role;
  -- A poster sees their own ledger rows and no one else's.
  ALTER TABLE public.wallet_transactions ENABLE ROW LEVEL SECURITY;
  CREATE POLICY own ON public.wallet_transactions FOR SELECT TO authenticated USING (user_id = auth.uid());
  GRANT SELECT ON public.wallet_transactions TO authenticated;
  ${grab('20261002120000_assignment_and_submission_integrity.sql', 'fn_completion_submissions_guard')}
  CREATE TRIGGER trg_completion_submissions_guard BEFORE INSERT OR UPDATE ON public.completion_submissions FOR EACH ROW EXECUTE FUNCTION public.fn_completion_submissions_guard();
`);

let n = 100;
async function job({ status = 'in_progress', honor = false, version = 1, work = 'pending', helper = HELPER, released, refunded = false, card, dispute } = {}) {
  const jobId = id(++n);
  await db.query(`INSERT INTO public.bounties (id, status, poster_id, user_id, accepted_by, is_for_honor, payment_architecture_version) VALUES ($1, $2, $3, $3, $4, $5, $6)`, [jobId, status, POSTER, helper, honor, version]);
  if (!honor && version === 1) await db.query(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id) VALUES ($1, 'escrow', -40, $2)`, [POSTER, jobId]);
  if (work) await db.query(`INSERT INTO public.completion_submissions (bounty_id, hunter_id, status) VALUES ($1, $2, $3)`, [jobId, HELPER, work]);
  if (released) await db.query(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id, status, created_at) VALUES ($1, 'release', 36.8, $2, $3, now() - $4::interval)`, [released.to ?? HELPER, jobId, released.status ?? 'completed', released.ago ?? '1 hour']);
  if (refunded) await db.query(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id) VALUES ($1, 'refund', 40, $2)`, [POSTER, jobId]);
  if (card) await db.query(`INSERT INTO public.bounty_payments VALUES ($1, $2, $3)`, [jobId, card.status, card.transfer ?? null]);
  if (dispute) await db.query(`INSERT INTO public.bounty_disputes (bounty_id, status) VALUES ($1, $2)`, [jobId, dispute]);
  return jobId;
}
async function setWork(jobId, to, { uid = POSTER, role = 'authenticated' } = {}) {
  let error = null;
  await db.exec('BEGIN');
  try {
    await db.query(`SELECT set_config('test.uid', $1, true)`, [uid ?? '']);
    await db.exec(`SET LOCAL ROLE ${role}`);
    await db.query(`UPDATE public.completion_submissions SET status = $2 WHERE bounty_id = $1`, [jobId, to]);
  } catch (e) { error = e.message; }
  await db.exec(error ? 'ROLLBACK' : 'COMMIT');
  return error;
}
const work = async (jobId) => (await rows(`SELECT status, reviewed_at FROM public.completion_submissions WHERE bounty_id = $1 ORDER BY submitted_at DESC LIMIT 1`, [jobId]))[0];
const state = async (jobId) => (await rows(`SELECT status::text AS s, completed_at FROM public.bounties WHERE id = $1`, [jobId]))[0];
const REFUSED = /paid_work_approval_requires_payment/;

console.log('== before');
check('a poster can approve paid work without paying', (await setWork(await job(), 'approved')) === null);

await db.exec(migration);
await db.exec(migration);

console.log('== approved means paid');
{
  const unpaid = await job();
  check('wallet job, nothing sent: refused, and the work still waits for review', REFUSED.test((await setWork(unpaid, 'approved')) ?? '') && (await work(unpaid)).status === 'pending');
  check('...asking for changes or declining is not affected', (await setWork(unpaid, 'revision_requested')) === null && (await work(unpaid)).status === 'revision_requested');
  check('...nor does it help to approve from there', REFUSED.test((await setWork(unpaid, 'approved')) ?? ''));
  check('wallet job, a release that has not finished: refused', REFUSED.test((await setWork(await job({ released: { status: 'pending' } }), 'approved')) ?? ''));
  const paid = await job({ released: {} });
  check('wallet job, paid: approved, though the release is the helper\'s row', (await setWork(paid, 'approved')) === null && (await work(paid)).status === 'approved');
  check('...and a second tap is fine', (await setWork(paid, 'approved')) === null);
  check('paid after changes were asked for: approved', (await setWork(await job({ released: {}, work: 'revision_requested' }), 'approved')) === null);
  check('for honor: approved', (await setWork(await job({ honor: true }), 'approved')) === null);
  check('card job, transfer made but not confirmed yet: approved', (await setWork(await job({ version: 2, card: { status: 'release_pending', transfer: 'tr_1' } }), 'approved')) === null);
  check('card job, money only held: refused', REFUSED.test((await setWork(await job({ version: 2, card: { status: 'captured' } }), 'approved')) ?? ''));
  check('card job, "release_pending" with no transfer (held for review): refused', REFUSED.test((await setWork(await job({ version: 2, card: { status: 'release_pending' } }), 'approved')) ?? ''));
  check('third rail: approval comes first, as its release needs', (await setWork(await job({ version: 3 }), 'approved')) === null);
  check('the server may (a reviewed release approves after it pays)', (await setWork(await job(), 'approved', { uid: null, role: 'service_role' })) === null);
  check('staff may (a dispute decision)', (await setWork(await job(), 'approved', { uid: ADMIN })) === null);
}

console.log('== paid means finished');
{
  await db.exec(`DELETE FROM public.bounties; DELETE FROM public.completion_submissions; DELETE FROM public.wallet_transactions; DELETE FROM public.bounty_payments`);
  const close = {
    'paid an hour ago, work never marked approved': await job({ released: {} }),
    'paid, and changes had been asked for': await job({ released: {}, work: 'revision_requested' }),
    'paid, work approved, job never closed': await job({ released: {}, work: 'approved' }),
    'paid without any submission': await job({ released: {}, work: null }),
    'paid, with an old dispute long closed': await job({ released: {}, dispute: 'closed' }),
  };
  const leave = {
    'paid three minutes ago: the app is still at it': await job({ released: { ago: '3 minutes' } }),
    'not paid': await job(),
    'release not finished': await job({ released: { status: 'pending' } }),
    'paid to someone else': await job({ released: { to: ADMIN } }),
    'released and refunded': await job({ released: {}, refunded: true }),
    'an open dispute': await job({ released: {}, dispute: 'open' }),
    'a request to cancel is open': await job({ released: {}, status: 'cancellation_requested' }),
    'already cancelled': await job({ released: {}, status: 'cancelled' }),
    'a card job: Stripe closes those': await job({ version: 2, released: {} }),
  };
  const ledger = async () => (await rows(`SELECT count(*)::int AS n, sum(amount) AS total FROM public.wallet_transactions`))[0];
  const before = await ledger();
  const [{ n: done }] = await rows(`SELECT public.fn_finish_paid_jobs() AS n`);
  check(`closes exactly the ${Object.keys(close).length} that should be`, done === Object.keys(close).length, done);
  for (const [label, j] of Object.entries(close)) {
    const [s, w] = [await state(j), await work(j)];
    const [{ at }] = await rows(`SELECT created_at AS at FROM public.wallet_transactions WHERE bounty_id = $1 AND type = 'release'`, [j]);
    check(`closed: ${label}`, s.s === 'completed' && +s.completed_at === +at && (!w || w.status === 'approved'), { s, w });
  }
  for (const [label, j] of Object.entries(leave)) {
    const s = await state(j);
    check(`left alone: ${label}`, s.s !== 'completed' && (await work(j)).status === 'pending', s);
  }
  check('no money moved', JSON.stringify(await ledger()) === JSON.stringify(before));
  check('running it again does nothing', (await rows(`SELECT public.fn_finish_paid_jobs() AS n`))[0].n === 0);
  const [cron] = await rows(`SELECT count(*)::int AS n, max(command) AS command FROM cron.job WHERE jobname = 'finish-paid-jobs'`);
  await db.exec(cron.command);
  check('scheduled once however often the migration runs, with a heartbeat that is watched', cron.n === 1 && (await rows(`SELECT count(*)::int AS n FROM public.heartbeats WHERE job = 'finish-paid-jobs'`))[0].n === 1 && (await rows(`SELECT count(*)::int AS n FROM public.job_health_expectations`))[0].n === 1);
  const open = [];
  for (const role of ['anon', 'authenticated']) if ((await rows(`SELECT has_function_privilege($1, 'public.fn_finish_paid_jobs(interval)', 'EXECUTE') AS ok`, [role]))[0].ok) open.push(role);
  check('people can\'t run it', open.length === 0, open);
}

console.log('== rollback');
for (const env of ['production', 'staging']) {
  await db.exec(read(`rollbacks/${env}/${NAME}.down.sql`));
  check(`${env}: back to before, nothing left scheduled`, (await setWork(await job(), 'approved')) === null && (await rows(`SELECT count(*)::int AS n FROM cron.job`))[0].n === 0 && (await rows(`SELECT to_regprocedure('public.fn_finish_paid_jobs(interval)') IS NULL AS ok`))[0].ok);
  await db.exec(migration);
}

await db.close();
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
