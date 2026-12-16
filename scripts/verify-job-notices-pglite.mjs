#!/usr/bin/env node
/* scripts/verify-job-notices-pglite.mjs
 *
 * What both people are told at the moments that matter, on an in-process
 * PostgreSQL (PGlite), for
 *   20261216140000_job_ending_notices.sql    (#1188, #1189)
 *   20261216140100_payment_notices.sql       (#1190, #1191, #1234, #1182 wording)
 *
 * Who hears about a cancelled, closed, rejected, disputed, paid, checked or
 * stopped job, that each person hears it once, that nothing false is said about
 * money, that reminders stop while our team holds the payment, and rollback.
 * The functions around the notices are the repo's own: the reopen RPC, the
 * reviewed-release finish, the review window and the rating reminder.
 *
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-job-notices-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, 'supabase', p), 'utf8').replace(/\r\n/g, '\n');
const ENDINGS = '20261216140000_job_ending_notices';
const PAYMENTS = '20261216140100_payment_notices';
const grab = (file, name) => {
  const sql = read(`migrations/${file}`);
  const a = sql.lastIndexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  if (a < 0) throw new Error(`${name} not found in ${file}`);
  const tag = /\bAS\s+(\$[a-zA-Z_]*\$)/.exec(sql.slice(a));
  const end = sql.indexOf(tag[1], a + tag.index + tag[0].length) + tag[1].length;
  // Up to the semicolon: some older ones name their language after the body.
  return sql.slice(a, sql.indexOf(';', end - 1) + 1);
};

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n       got ${JSON.stringify(detail)}`}`);
};
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [POSTER, HELPER, READY, ADMIN, NAMELESS] = [1, 2, 3, 4, 5].map(id);

const db = await PGlite.create();
const rows = async (sql, p) => (await db.query(sql, p)).rows;
await db.exec(`
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
  CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT COALESCE(auth.uid() = '${ADMIN}', false) $$;
  CREATE TYPE public.wallet_tx_type_enum AS ENUM ('escrow', 'release', 'refund');
  CREATE TYPE public.wallet_tx_status_enum AS ENUM ('pending', 'completed', 'failed');
  CREATE TYPE public.bounty_status_enum AS ENUM ('open', 'in_progress', 'completed', 'archived', 'deleted', 'cancelled', 'cancellation_requested');
  CREATE TYPE public.request_status_enum AS ENUM ('pending', 'accepted', 'rejected');
  CREATE TYPE public.role_context AS ENUM ('poster', 'hunter');
  CREATE TABLE public.profiles (id uuid PRIMARY KEY, username text, display_name text, stripe_connect_account_id text, stripe_connect_payouts_enabled boolean);
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, title text, amount numeric, status public.bounty_status_enum, poster_id uuid, user_id uuid, accepted_by uuid,
    accepted_request_id uuid, is_for_honor boolean DEFAULT false, payment_architecture_version int DEFAULT 1, completed_at timestamptz, updated_at timestamptz DEFAULT now());
  CREATE TABLE public.bounty_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, status public.request_status_enum, rejection_source text, rejected_at timestamptz);
  CREATE TABLE public.completion_submissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, status text DEFAULT 'pending', poster_feedback text,
    submitted_at timestamptz DEFAULT now(), reviewed_at timestamptz, poster_rating_reminder_sent_at timestamptz,
    review_reminder_24h_sent_at timestamptz, review_reminder_48h_sent_at timestamptz, review_escalated_at timestamptz);
  CREATE TABLE public.ratings (bounty_id uuid, from_user_id uuid, to_user_id uuid);
  CREATE TABLE public.bounty_cancellations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, requester_id uuid, requester_type public.role_context, status varchar DEFAULT 'pending',
    responder_id uuid, response_message text, refund_amount numeric, resolved_at timestamptz, created_at timestamptz DEFAULT clock_timestamp());
  CREATE TABLE public.bounty_disputes (id serial PRIMARY KEY, bounty_id uuid, initiator_id uuid, cancellation_id uuid, status varchar DEFAULT 'open', resolution text, created_at timestamp DEFAULT now(), updated_at timestamptz DEFAULT now());
  CREATE FUNCTION public.stamp() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
  CREATE TRIGGER stamp BEFORE UPDATE ON public.bounty_disputes FOR EACH ROW EXECUTE FUNCTION public.stamp();
  CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, type public.wallet_tx_type_enum, amount numeric, bounty_id uuid,
    status public.wallet_tx_status_enum DEFAULT 'completed', metadata jsonb, created_at timestamptz DEFAULT now());
  CREATE TABLE public.bounty_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, status text, stripe_transfer_id text, stripe_charge_id text, created_at timestamptz DEFAULT now());
  CREATE TABLE public.bounty_v3_funding (bounty_id uuid, state text, stripe_transfer_id text, last_error_code text, captured_at timestamptz, stripe_charge_id text);
  CREATE TABLE public.bounty_owner_refund_claims (bounty_id uuid);
  CREATE TABLE public.release_reviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid UNIQUE, rail text DEFAULT 'v1', poster_id uuid, hunter_id uuid, status text DEFAULT 'release_pending',
    released_at timestamptz, updated_at timestamptz DEFAULT now());
  CREATE TABLE public.support_cases (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, kind text, status text DEFAULT 'open');
  -- seq is this harness's own: PGlite's clock ticks in milliseconds, so two notices can share a created_at.
  CREATE TABLE public.notifications_outbox (seq bigserial, id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipients jsonb, title text, body text, data jsonb, bounty_id text, created_at timestamptz DEFAULT clock_timestamp());
  CREATE TABLE public.completion_review_policy (id boolean PRIMARY KEY DEFAULT true, window_hours int DEFAULT 72, first_reminder_hours int DEFAULT 24, second_reminder_hours int DEFAULT 48,
    rollout_at timestamptz DEFAULT now() - interval '90 days');
  INSERT INTO public.completion_review_policy (id) VALUES (true);
  CREATE TABLE public.trust_review_queue (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text, bounty_id uuid, submission_id uuid, dispute_id int, poster_id uuid, hunter_id uuid, status text DEFAULT 'open',
    opened_at timestamptz DEFAULT now(), due_at timestamptz, facts jsonb, auto_release_eligible boolean, auto_release_blockers text[], resolution text, resolution_source text, resolved_at timestamptz, updated_at timestamptz);
  CREATE UNIQUE INDEX ON public.trust_review_queue (submission_id) WHERE kind = 'completion_review_overdue';
  CREATE FUNCTION public.fn_completion_auto_release_blockers(uuid) RETURNS text[] LANGUAGE sql AS $$ SELECT '{}'::text[] $$;
  CREATE FUNCTION public.fn_bounty_party_activity(uuid) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
  CREATE FUNCTION public.fn_trust_review_page_admins(text, text, jsonb) RETURNS void LANGUAGE sql AS $$ SELECT $$;
  CREATE FUNCTION public.record_bounty_event(text, text, text, uuid, uuid, timestamptz, numeric, text, jsonb) RETURNS void LANGUAGE sql AS $$ SELECT $$;
  CREATE FUNCTION public.assert_account_active(uuid) RETURNS void LANGUAGE sql AS $$ SELECT $$;
  CREATE FUNCTION public.get_display_name(user_id uuid) RETURNS text LANGUAGE sql STABLE AS
    $$ SELECT COALESCE((SELECT COALESCE(NULLIF(btrim(p.display_name), ''), NULLIF(btrim(p.username), '')) FROM public.profiles p WHERE p.id = $1), 'A hunter') $$;
  ${grab('20261128200000_notify_offers_not_chosen.sql', 'fn_job_poster_first_name')}
  ${grab('20261012120100_admin_financial_action_guards.sql', 'fn_bounty_unsettled_escrow_reason')}
  ${grab('20261210130000_reopen_bounty_after_hunter_cancellation.sql', 'reopen_bounty_after_hunter_cancellation')}
  ${grab('20261209120000_release_review_hold.sql', 'fn_finish_reviewed_release')}
  -- What these two migrations replace, as main has it.
  ${grab('20260812020000_drop_self_directed_review_needed_notification.sql', 'handle_bounty_status_notification')}
  ${grab('20260812000000_notify_poster_on_completion_submission.sql', 'handle_completion_review_notification')}
  ${grab('20260912033828_notify_unready_payee_on_release.sql', 'fn_notify_unready_payee_on_release')}
  ${grab('20260915060005_ratings_completion_loop.sql', 'fn_remind_pending_hunter_ratings')}
  ${grab('20261002120100_review_window_and_recourse_queue.sql', 'fn_process_completion_review_window')}
  CREATE TRIGGER trg_bounty_status_notification AFTER UPDATE ON public.bounties FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION public.handle_bounty_status_notification();
  CREATE TRIGGER trg_completion_review_notification AFTER UPDATE OF status ON public.completion_submissions FOR EACH ROW EXECUTE FUNCTION public.handle_completion_review_notification();
  CREATE TRIGGER trg_wallet_tx_notify_unready_payee AFTER INSERT ON public.wallet_transactions FOR EACH ROW
    WHEN (NEW.type = 'release' AND NEW.status = 'completed') EXECUTE FUNCTION public.fn_notify_unready_payee_on_release();
  CREATE TRIGGER trg_wallet_tx_notify_unready_payee_on_promote AFTER UPDATE ON public.wallet_transactions FOR EACH ROW
    WHEN (NEW.type = 'release' AND NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed') EXECUTE FUNCTION public.fn_notify_unready_payee_on_release();
  -- Live in the database; no migration in the repo creates it.
  CREATE FUNCTION public.trg_fn_cascade_dispute_resolution() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
  BEGIN
    IF NEW.status = 'resolved_hunter_wins' THEN
      UPDATE public.bounties SET status = 'completed' WHERE id = NEW.bounty_id AND status IN ('open', 'in_progress', 'cancellation_requested');
      UPDATE public.completion_submissions SET status = 'approved', reviewed_at = COALESCE(reviewed_at, now()) WHERE bounty_id = NEW.bounty_id AND status IN ('pending', 'revision_requested');
    ELSIF NEW.status = 'resolved_poster_wins' THEN
      UPDATE public.bounties SET status = 'cancelled' WHERE id = NEW.bounty_id AND status IN ('open', 'in_progress', 'cancellation_requested');
      UPDATE public.completion_submissions SET status = 'rejected', reviewed_at = COALESCE(reviewed_at, now()) WHERE bounty_id = NEW.bounty_id AND status IN ('pending', 'revision_requested');
    END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER trg_bounty_disputes_cascade_resolution AFTER UPDATE OF status ON public.bounty_disputes FOR EACH ROW EXECUTE FUNCTION public.trg_fn_cascade_dispute_resolution();
  INSERT INTO public.profiles VALUES ('${POSTER}', 'sam', 'Sam P', NULL, NULL), ('${HELPER}', 'ana', 'Ana', NULL, NULL), ('${READY}', 'rio', 'Rio', 'acct_1', true),
    ('${ADMIN}', 'root', 'Root', NULL, NULL), ('${NAMELESS}', '  ', NULL, NULL, NULL);
`);

const as = (who) => db.query(`SELECT set_config('test.uid', $1, false)`, [who ?? '']);
let n = 100;
async function job({ status = 'in_progress', title = 'Move a couch', poster = POSTER, helper = HELPER, honor = false, version = 1, escrow = !honor && version === 1, work } = {}) {
  const jobId = id(++n);
  await db.query(
    `INSERT INTO public.bounties (id, title, amount, status, poster_id, user_id, accepted_by, is_for_honor, payment_architecture_version) VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8)`,
    [jobId, title, honor ? 0 : 40, status, poster, helper, honor, version]
  );
  if (escrow) await db.query(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id) VALUES ($1, 'escrow', -40, $2)`, [poster, jobId]);
  if (work) await db.query(`INSERT INTO public.completion_submissions (bounty_id, hunter_id, status, submitted_at) VALUES ($1, $2, 'pending', now() - $3::interval)`, [jobId, helper, work]);
  return jobId;
}
const setStatus = (jobId, status) => db.query(`UPDATE public.bounties SET status = $2 WHERE id = $1`, [jobId, status]);
const approve = (jobId) => db.query(`UPDATE public.completion_submissions SET status = 'approved', reviewed_at = now() WHERE bounty_id = $1`, [jobId]);
/** As the wallet does it: a pending row, then promoted. */
async function release(jobId, payee = HELPER, metadata = {}) {
  const [tx] = await rows(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id, status, metadata) VALUES ($1, 'release', 36.8, $2, 'pending', $3) RETURNING id`, [payee, jobId, JSON.stringify(metadata)]);
  await db.query(`UPDATE public.wallet_transactions SET status = 'completed' WHERE id = $1`, [tx.id]);
  return tx.id;
}
const refund = (jobId) => db.query(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id) VALUES ($1, 'refund', 40, $2)`, [POSTER, jobId]);
/** Every notice about one job, oldest first, as [who, title, body, data]. */
const names = { [POSTER]: 'poster', [HELPER]: 'helper', [READY]: 'helper', [NAMELESS]: 'poster' };
async function heard(jobId, who) {
  const all = (await rows(`SELECT * FROM public.notifications_outbox WHERE bounty_id = $1 ORDER BY seq`, [jobId])).map((r) => ({
    who: names[r.recipients[0]] ?? r.recipients[0], title: r.title, body: r.body, data: r.data }));
  return who ? all.filter((x) => x.who === who) : all;
}
const says = (notices) => notices.map((x) => `${x.title} | ${x.body}`);
const one = (notices, title, ...parts) => notices.length === 1 && notices[0].title === title && parts.every((p) => notices[0].body.includes(p));

console.log('== before: what people get today');
{
  const j = await job({});
  await setStatus(j, 'cancellation_requested');
  check('a helper who asks to cancel gets the raw status name', /status is now: cancellation_requested/.test((await heard(j))[0]?.body ?? ''));
  const k = await job({ work: '1 hour' });
  await release(k);
  await approve(k);
  check('one approval: several notices at once, one of them without a type', (await heard(k, 'helper')).length === 2 && (await rows(`SELECT count(*)::int AS c FROM public.notifications_outbox WHERE data ->> 'type' IS NULL`))[0].c === 1);
}

for (let i = 0; i < 2; i += 1) {
  await db.exec(read(`migrations/${ENDINGS}.sql`));
  await db.exec(read(`migrations/${PAYMENTS}.sql`));
}
check('both migrations apply, twice', true);

console.log('== a job ends early');
{
  const cancelled = await job({});
  await as(POSTER);
  await setStatus(cancelled, 'cancelled');
  check('the poster cancels: by name, plainly, once', one(await heard(cancelled), 'Job cancelled', 'Sam cancelled "Move a couch".'.replace('Sam', 'sam'), 'Please stop work', 'contact Bounty support'), says(await heard(cancelled)));
  const back = await job({});
  await refund(back);
  await setStatus(back, 'deleted');
  check('with the money already returned, it says so', one(await heard(back), 'Job closed', 'The payment went back to sam.'), says(await heard(back)));

  await as(ADMIN);
  const support = await job({});
  await setStatus(support, 'cancelled');
  check('support cancels: says support, not the poster', one(await heard(support), 'Job cancelled', 'Bounty support cancelled'), says(await heard(support)));
  await as(null);
  const system = await job({ poster: NAMELESS, title: '  ' });
  await setStatus(system, 'archived');
  check('nobody in particular: passive, and no blank names', one(await heard(system), 'Job closed', '"your job" was closed.'), says(await heard(system)));

  const quiet = {
    'the helper asked to cancel': [await job({}), 'cancellation_requested'],
    'a finished job is archived': [await job({ status: 'completed' }), 'archived'],
    'a finished job is deleted': [await job({ status: 'completed' }), 'deleted'],
    'a cancelled job is deleted': [await job({ status: 'cancelled' }), 'deleted'],
    'nobody was hired': [await job({ status: 'open', helper: null }), 'cancelled'],
    'work starts': [await job({ status: 'open' }), 'in_progress'],
  };
  for (const [label, [j, to]] of Object.entries(quiet)) {
    await setStatus(j, to);
    check(`quiet: ${label}`, (await heard(j)).length === 0, says(await heard(j)));
  }
  const own = await job({ honor: true });
  await as(HELPER);
  await setStatus(own, 'cancelled');
  check('quiet: the helper ended it themselves', (await heard(own)).length === 0, says(await heard(own)));
  await as(POSTER);
  const paid = await job({});
  await release(paid);
  const before = (await heard(paid)).length;
  await setStatus(paid, 'archived');
  check('quiet: already paid, the row just never closed', (await heard(paid)).length === before, says(await heard(paid)));
}

console.log('== the answer to a request to cancel');
async function asked(opts) {
  const j = await job({ status: 'cancellation_requested', ...opts });
  const [c] = await rows(`INSERT INTO public.bounty_cancellations (bounty_id, requester_id, requester_type) VALUES ($1, $2, 'hunter') RETURNING id`, [j, HELPER]);
  return [j, c.id];
}
{
  await as(POSTER);
  const [yes, c1] = await asked();
  await refund(yes);
  await db.query(`UPDATE public.bounty_cancellations SET status = 'accepted', responder_id = $2, response_message = $3, refund_amount = 40, resolved_at = now() WHERE id = $1`, [c1, POSTER, '  No problem, thanks anyway  ']);
  await setStatus(yes, 'cancelled');
  check('yes: told once, where the money went, and what the poster wrote', one(await heard(yes, 'helper'), 'sam accepted your cancellation', 'You\'re off "Move a couch".', 'The payment went back to sam.', 'sam said: "No problem, thanks anyway"'), says(await heard(yes)));
  check('...as a cancellation_accepted notice, and the poster is not told their own answer', (await heard(yes))[0].data.type === 'cancellation_accepted' && (await heard(yes)).length === 1);

  const [no, c2] = await asked();
  await db.query(`UPDATE public.bounty_cancellations SET status = 'rejected', responder_id = $2, response_message = 'Please finish, you are nearly done' WHERE id = $1`, [c2, POSTER]);
  await setStatus(no, 'in_progress');
  check('no: told once, with the reason and a way out', one(await heard(no), 'sam wants you to finish the job', 'is still yours, and your payment is still held.', 'Please finish, you are nearly done', 'contact Bounty support') && (await heard(no))[0].data.type === 'cancellation_rejected', says(await heard(no)));
  const [honor, c3] = await asked({ honor: true });
  await db.query(`UPDATE public.bounty_cancellations SET status = 'rejected', responder_id = $2 WHERE id = $1`, [c3, POSTER]);
  check('no, for honor, no message: nothing about money and no empty quote', one(await heard(honor), 'sam wants you to finish the job') && !/payment|said/.test((await heard(honor))[0].body), says(await heard(honor)));

  const [open, c4] = await asked();
  await db.query(`SELECT public.reopen_bounty_after_hunter_cancellation($1, 'All good')`, [c4]);
  const reopened = await heard(open);
  check('reopened instead: the reopen notice only', reopened.length === 1 && reopened[0].data.reopened === true, says(reopened));

  await as(ADMIN);
  const [staff, c5] = await asked();
  await db.transaction(async (tx) => {
    await tx.query(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id) VALUES ($1, 'refund', 40, $2)`, [POSTER, staff]);
    await tx.query(`UPDATE public.bounty_cancellations SET status = 'accepted', responder_id = $2, response_message = 'internal: third time this month', refund_amount = 40 WHERE id = $1`, [c5, ADMIN]);
    await tx.query(`UPDATE public.bounties SET status = 'cancelled' WHERE id = $1`, [staff]);
  });
  check('support says yes for the poster: the helper hears it from support, without the internal note', one(await heard(staff, 'helper'), 'Bounty support accepted your cancellation', 'The payment went back to sam.') && !/internal/.test(JSON.stringify(await heard(staff))), says(await heard(staff)));
  check('...and the poster, who never answered, learns what happened to their money', one(await heard(staff, 'poster'), 'Bounty support cancelled your job', 'Ana asked to leave', 'Your $40.00 is back in your Bounty balance.'), says(await heard(staff, 'poster')));

  // An old yes must not silence a later, different ending.
  await as(POSTER);
  const again = await job({});
  await db.query(`INSERT INTO public.bounty_cancellations (bounty_id, requester_id, requester_type, status, created_at) VALUES ($1, $2, 'hunter', 'accepted', now() - interval '9 days')`, [again, HELPER]);
  await setStatus(again, 'cancelled');
  check('hired again after an old request, then cancelled: told', one(await heard(again), 'Job cancelled'), says(await heard(again)));
  const [unanswered] = await asked();
  await as(ADMIN);
  await setStatus(unanswered, 'cancelled');
  check('ended while the request was still unanswered: told', one(await heard(unanswered), 'Job cancelled', 'Bounty support'), says(await heard(unanswered)));
}

console.log('== a dispute is decided');
async function disputed(initiator, { cancellation = null, ...opts } = {}) {
  const j = await job({ work: '1 day', ...opts });
  const [d] = await rows(`INSERT INTO public.bounty_disputes (bounty_id, initiator_id, cancellation_id) VALUES ($1, $2, $3) RETURNING id`, [j, initiator, cancellation]);
  return [j, (status, resolution = 'notes') => db.query(`UPDATE public.bounty_disputes SET status = $2, resolution = $3 WHERE id = $1`, [d.id, status, resolution])];
}
{
  await as(ADMIN);
  const [lost, decideLost] = await disputed(POSTER);
  await decideLost('resolved_poster_wins');
  check('the poster opened it and won: the helper is told, once', one(await heard(lost), 'Dispute decided', "in sam's favor, so the job is closed") && (await heard(lost))[0].data.type === 'dispute_resolved', says(await heard(lost)));
  const [won, decideWon] = await disputed(POSTER);
  await decideWon('resolved_hunter_wins');
  check('the poster opened it and the helper won: told, and no second "approved" notice', one(await heard(won), 'Dispute decided in your favor', "We'll tell you when the payment is sent."), says(await heard(won)));
  await db.query(`INSERT INTO public.wallet_transactions (user_id, type, amount, bounty_id, metadata) VALUES ($1, 'release', 36.8, $2, '{"reason":"dispute_resolved_hunter_wins"}')`, [HELPER, won]);
  check('...then the money: not "sam approved", because sam did not', (await heard(won)).length === 2 && (await heard(won))[1].title === '$36.80 added to your balance', says(await heard(won)));
  const [mine, decideMine] = await disputed(HELPER);
  await decideMine('resolved_poster_wins');
  check('the helper opened it: the admin screen tells them, so nothing from here', (await heard(mine)).length === 0, says(await heard(mine)));
  const [j] = await asked();
  const [c] = await rows(`SELECT id FROM public.bounty_cancellations WHERE bounty_id = $1`, [j]);
  const [d] = await rows(`INSERT INTO public.bounty_disputes (bounty_id, initiator_id, cancellation_id) VALUES ($1, $2, $3) RETURNING id`, [j, POSTER, c.id]);
  await db.query(`UPDATE public.bounty_disputes SET status = 'resolved_poster_wins' WHERE id = $1`, [d.id]);
  check('the dispute is about their own request: the admin screen tells them', (await heard(j)).length === 0, says(await heard(j)));
  const [closed, decideClosed] = await disputed(POSTER);
  await decideClosed('closed');
  check('closed with no decision: nothing', (await heard(closed)).length === 0, says(await heard(closed)));
}

console.log('== the work is approved and paid');
{
  await as(POSTER);
  const paid = await job({ work: '1 hour' });
  const tx = await release(paid);
  await approve(paid);
  const p = await heard(paid, 'helper');
  check('one notice: who, how much, and the next step', one(p, 'sam approved your work', '$36.80 for "Move a couch" is in your Bounty balance. Finish payout setup'), says(p));
  check('...with a type the bell shows and that opens payout setup', p[0]?.data.type === 'payout_setup_required' && p[0].data.bountyId === paid && p[0].data.kind === 'release_pending_payout_setup', p[0]?.data);
  await db.query(`UPDATE public.wallet_transactions SET metadata = '{"note":"later edit"}' WHERE id = $1`, [tx]);
  check('...not repeated when the ledger row is edited later', (await heard(paid, 'helper')).length === 1);
  const ready = await job({ helper: READY, work: '1 hour' });
  await release(ready, READY);
  await approve(ready);
  const r = await heard(ready, 'helper');
  check('payouts already set up: no setup sentence, and it opens the job', one(r, 'sam approved your work', 'is in your Bounty balance.') && !/payout setup/.test(r[0].body) && r[0].data.type === 'payment', says(r));

  const honor = await job({ honor: true, work: '1 hour' });
  await approve(honor);
  check('for honor: thanks, and nothing about money', one(await heard(honor), 'sam approved your work', 'is done. Thank you for helping.') && !/payment|\$|balance/i.test((await heard(honor))[0].body), says(await heard(honor)));
  const card = await job({ version: 2, work: '1 hour' });
  await db.query(`INSERT INTO public.bounty_payments (bounty_id, status, stripe_transfer_id) VALUES ($1, 'release_pending', 'tr_1')`, [card]);
  await approve(card);
  check('card job with the transfer made: on its way', one(await heard(card), 'sam approved your work', 'is on its way.'), says(await heard(card)));
  const unsent = await job({ version: 2, work: '1 hour' });
  await db.query(`INSERT INTO public.bounty_payments (bounty_id, status) VALUES ($1, 'captured')`, [unsent]);
  await approve(unsent);
  check('approved but nothing sent: says held, never "on its way"', one(await heard(unsent), 'sam approved your work', 'is still held by Bounty.') && !/on its way/.test((await heard(unsent))[0].body), says(await heard(unsent)));
  const changes = await job({ work: '1 hour' });
  await db.query(`UPDATE public.completion_submissions SET status = 'revision_requested', poster_feedback = 'Other side too' WHERE bounty_id = $1`, [changes]);
  check('changes asked for: unchanged', one(await heard(changes), 'Revision Requested', 'Check the feedback and resubmit') && (await heard(changes))[0].data.feedback === 'Other side too', says(await heard(changes)));

  // Ratings. The helper was asked in the same second they were paid.
  const prompts = async (jobId) => (await heard(jobId, 'helper')).filter((x) => x.data.subtype === 'rating_prompt');
  const finishedAgo = async (jobId, ago) => {
    await setStatus(jobId, 'completed');
    await db.query(`UPDATE public.completion_submissions SET reviewed_at = now() - $2::interval WHERE bounty_id = $1`, [jobId, ago]);
  };
  const run = () => db.query(`SELECT public.fn_remind_pending_hunter_ratings()`);
  await finishedAgo(paid, '20 minutes');
  await run();
  check('rating ask: not yet at 20 minutes', (await prompts(paid)).length === 0);
  await finishedAgo(paid, '61 minutes');
  await run();
  await run();
  check('...once, an hour later', one(await prompts(paid), 'How was working with sam?', 'Leave a quick rating for "Move a couch"'), says(await prompts(paid)));
  await finishedAgo(ready, '2 hours');
  await db.query(`INSERT INTO public.ratings VALUES ($1, $2, $3)`, [ready, READY, POSTER]);
  await finishedAgo(honor, '3 days');
  await finishedAgo(changes, '2 hours');
  await run();
  check('...not to someone who already rated, nor about work from days ago, nor unapproved work', (await prompts(ready)).length + (await prompts(honor)).length + (await prompts(changes)).length === 0);
  check('the poster\'s own 24-hour rating reminder still works', (await heard(honor, 'poster')).filter((x) => x.data.type === 'rating_reminder').length === 1, says(await heard(honor, 'poster')));
}

console.log('== our team holds a payment');
const clock = async () => db.query(`SELECT public.fn_process_completion_review_window()`);
const hold = async (jobId, status = 'release_pending') => (await rows(`INSERT INTO public.release_reviews (bounty_id, poster_id, hunter_id, status) VALUES ($1, $2, $3, $4) RETURNING id`, [jobId, POSTER, HELPER, status]))[0].id;
{
  await as(null);
  const held = await job({ work: '1 hour' });
  const review = await hold(held);
  check('held: the poster is told it is being checked and to do nothing', one(await heard(held, 'poster'), "We're checking this payment", 'Your money is still held', "you don't need to do anything"), says(await heard(held)));
  check('held: so is the helper, who learns the work was approved', one(await heard(held, 'helper'), 'sam approved your work', "We'll tell you when it's sent."), says(await heard(held)));

  // The same four days for a held job, a stopped one, one support is helping
  // through, and one the poster really did ignore.
  const stopped = await job({ work: '1 hour' });
  const stoppedReview = await hold(stopped);
  await db.query(`UPDATE public.release_reviews SET status = 'rejected' WHERE id = $1`, [stoppedReview]);
  const helped = await job({ work: '1 hour' });
  await db.query(`INSERT INTO public.support_cases (bounty_id, kind) VALUES ($1, 'release_blocked')`, [helped]);
  const ignored = await job({ work: '1 hour' });
  const count = async () => Object.fromEntries(await Promise.all(Object.entries({ held, stopped, helped, ignored }).map(async ([k, j]) => [k, (await heard(j)).filter((x) => /^review_/.test(x.data.subtype ?? '')).length])));
  for (const hours of [25, 49, 73]) {
    await db.query(`UPDATE public.completion_submissions SET submitted_at = now() - make_interval(hours => $1) WHERE bounty_id = ANY ($2)`, [hours, [held, stopped, helped, ignored]]);
    await clock();
  }
  const chased = await count();
  check('four days pass: only the poster who never answered is chased', chased.held === 0 && chased.stopped === 0 && chased.helped === 0 && chased.ignored === 4, chased);
  await db.query(`UPDATE public.support_cases SET status = 'resolved' WHERE bounty_id = $1`, [helped]);
  await clock();
  check('...and once support closes its case, the clock runs again', (await count()).helped > 0, await count());

  check('stopped: both are told the money is still held and who to ask', (await heard(stopped, 'poster')).at(-1).title === 'This payment was stopped' && (await heard(stopped, 'helper')).at(-1).title === 'Your payment was stopped'
    && (await heard(stopped)).slice(-2).every((x) => /still held/.test(x.body) && /Contact Bounty support/.test(x.body)), says(await heard(stopped)));

  await release(held);
  await db.query(`UPDATE public.release_reviews SET status = 'approved' WHERE id = $1`, [review]);
  const mid = (await heard(held, 'poster')).length;
  await db.query(`SELECT public.fn_finish_reviewed_release($1)`, [review]);
  await db.query(`SELECT public.fn_finish_reviewed_release($1)`, [review]);
  check('let through: the poster hears it went out, once, and not before it did', mid === 1 && (await heard(held, 'poster')).length === 2 && (await heard(held, 'poster'))[1].title === 'Your payment went out' && /on its way to Ana/.test((await heard(held, 'poster'))[1].body), says(await heard(held, 'poster')));
  check('...and the helper hears about the money, once', (await heard(held, 'helper')).length === 2 && /\$36\.80/.test((await heard(held, 'helper'))[1].body), says(await heard(held, 'helper')));
}

console.log('== nothing leaks, nothing blocks');
{
  const all = await rows(`SELECT title || ' ' || body AS t, data FROM public.notifications_outbox WHERE created_at > (SELECT max(created_at) FROM public.notifications_outbox WHERE data ->> 'kind' = 'release_pending_payout_setup' AND NOT data ? 'type')`);
  check('no notice contains a raw status name or an empty quote', all.length > 25 && !all.some((x) => /status is now|cancellation_requested|in_progress|""/.test(x.t)), all.filter((x) => /status is now|_/.test(x.t)).map((x) => x.t));
  check('every notice has a type and the job it is about', all.every((x) => x.data.type && x.data.bountyId), all.filter((x) => !x.data.type || !x.data.bountyId));
  const fns = ['fn_bounty_payment_sent(uuid)', 'fn_notify_cancellation_answer()', 'fn_notify_helper_of_dispute_outcome()', 'fn_notify_payee_on_release()', 'fn_notify_release_review()', 'fn_process_completion_review_window()', 'fn_remind_pending_hunter_ratings()'];
  const callable = [];
  for (const f of fns) for (const role of ['anon', 'authenticated']) if ((await rows(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [role, `public.${f}`]))[0].ok) callable.push(`${role} ${f}`);
  check('people can\'t call any of these themselves', callable.length === 0, callable);

  await as(POSTER);
  const [j, c] = await asked();
  const k = await job({ work: '1 hour' });
  const l = await job({});
  const [m, decide] = await disputed(POSTER);
  await db.exec(`ALTER TABLE public.notifications_outbox RENAME TO outbox_away`);
  await db.query(`UPDATE public.bounty_cancellations SET status = 'rejected', responder_id = $2 WHERE id = $1`, [c, POSTER]);
  await approve(k);
  await release(k);
  await setStatus(l, 'cancelled');
  await decide('resolved_poster_wins');
  await hold(l);
  await db.exec(`ALTER TABLE public.outbox_away RENAME TO notifications_outbox`);
  const [state] = await rows(`SELECT (SELECT status FROM public.bounty_cancellations WHERE id = $1) AS c, (SELECT status FROM public.completion_submissions WHERE bounty_id = $2) AS s, (SELECT status::text FROM public.bounties WHERE id = $3) AS b,
    (SELECT count(*)::int FROM public.wallet_transactions WHERE bounty_id = $2 AND type = 'release' AND status = 'completed') AS r, (SELECT status::text FROM public.bounties WHERE id = $4) AS d`, [c, k, l, m]);
  check('with the notice queue missing, every change still goes through', state.c === 'rejected' && state.s === 'approved' && state.b === 'cancelled' && state.r === 1 && state.d === 'cancelled', state);
}

console.log('== rollback');
{
  for (const env of ['production', 'staging']) {
    await db.exec(read(`rollbacks/${env}/${PAYMENTS}.down.sql`));
    await db.exec(read(`rollbacks/${env}/${ENDINGS}.down.sql`));
    await as(POSTER);
    const j = await job({ work: '1 hour' });
    await setStatus(j, 'cancellation_requested');
    await approve(j);
    const [gone] = await rows(`SELECT to_regprocedure('public.fn_bounty_payment_sent(uuid)') IS NULL AND to_regprocedure('public.fn_notify_payee_on_release()') IS NULL AND to_regprocedure('public.fn_notify_release_review()') IS NULL AS ok`);
    check(`${env}: the old notices are back and nothing of these is left`, gone.ok && (await heard(j)).length === 3, says(await heard(j)));
    await clock();
    await db.query(`SELECT public.fn_remind_pending_hunter_ratings()`);
    await db.exec(read(`migrations/${ENDINGS}.sql`));
    await db.exec(read(`migrations/${PAYMENTS}.sql`));
  }
  check('...and both apply again afterwards', true);
}

await db.close();
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
