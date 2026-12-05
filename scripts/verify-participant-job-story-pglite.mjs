/* scripts/verify-participant-job-story-pglite.mjs
 *
 * RLS and shape checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261129120000_participant_job_story.sql
 *
 * bounty_events, its admin-only policy and its grants are as live on staging
 * on 2026-11-29 (authenticated holds table grants; RLS is what stops it).
 * The ledger rows are shaped like the staging producers' output: the same
 * event types, keys, metadata and the hire's sweep of the chosen offer.
 *
 * Runs the same assertions twice: before the migration (what staging runs
 * today), where the participant checks must FAIL, then after it, where they
 * must all pass. Then applies the rollback and checks it leaves nothing.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-participant-job-story-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const NAME = '20261129120000_participant_job_story';
const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/${NAME}.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/staging/${NAME}.down.sql`, 'utf8');

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const P = id(1); // poster
const H1 = id(2); // chosen helper
const H2 = id(3); // helper whose offer was not chosen
const S = id(4); // stranger (files a report on the job)
const P2 = id(5); // another poster
const J1 = id(101); // v1 job, the whole loop
const J2 = id(102); // P2's job
const J3 = id(103); // v2 job (bounty_payments)
const J4 = id(104); // job with no ledger rows
const J5 = id(105); // hired, then cancelled with a refund
const SUB = id(201);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const SCHEMA = `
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

CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, poster_id uuid, user_id uuid, accepted_by uuid,
  title text, amount numeric, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.bounties ENABLE ROW LEVEL SECURITY;
CREATE POLICY bounties_read ON public.bounties FOR SELECT USING (true);

CREATE TABLE public.bounty_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key text NOT NULL UNIQUE, bounty_id uuid, actor_id uuid, event_type text NOT NULL,
  source text NOT NULL CHECK (source IN ('app', 'system', 'stripe', 'webhook', 'inferred')),
  correlation_id text, occurred_at timestamptz NOT NULL DEFAULT now(), amount numeric(12, 2),
  currency text NOT NULL DEFAULT 'usd', metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.bounty_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY bounty_events_select_admin ON public.bounty_events FOR SELECT
  USING ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
REVOKE ALL ON public.bounty_events FROM anon;
`;

const T = (m) => `2026-11-20T10:${String(m).padStart(2, '0')}:00Z`;
function ev(key, type, source, bounty, actor, minute, amount, meta) {
  return { key, type, source, bounty, actor, at: T(minute), amount, meta: meta ?? {} };
}
const EVENTS = [
  // J1: posted, two offers, the hire (with the chosen offer swept first, as
  // fn_accept_bounty_request does today), held, sent, sent back, sent again,
  // a problem reported, a listing report by a stranger, approved, paid.
  ev(`bounty.posted:${J1}`, 'bounty.posted', 'app', J1, P, 0, 25, { title: 'Rake the yard', funding_mode: 'at_accept' }),
  ev(`application.submitted:${id(301)}`, 'application.submitted', 'app', J1, H1, 1, null, { request_id: id(301), poster_id: P, has_message: true }),
  ev(`application.submitted:${id(302)}`, 'application.submitted', 'app', J1, H2, 2, null, { request_id: id(302), poster_id: P, has_message: true }),
  ev(`application.closed:${id(301)}`, 'application.closed', 'system', J1, null, 3, null, { request_id: id(301), hunter_id: H1, poster_id: P, rejection_source: 'system_bounty_closed' }),
  ev(`application.closed:${id(302)}`, 'application.closed', 'system', J1, null, 3, null, { request_id: id(302), hunter_id: H2, poster_id: P, rejection_source: 'system_bounty_closed' }),
  ev(`application.accepted:${id(301)}`, 'application.accepted', 'app', J1, P, 3, null, { request_id: id(301), hunter_id: H1, poster_id: P }),
  ev(`bounty.in_progress:${J1}`, 'bounty.in_progress', 'app', J1, P, 3, 25, { from: 'open', to: 'in_progress', hunter_id: H1 }),
  ev(`bounty.accepted:${J1}`, 'bounty.accepted', 'inferred', J1, H1, 3, 25, { hunter_id: H1, poster_id: P }),
  ev(`wallet:${id(401)}:escrow:completed`, 'payment.escrow_funded', 'app', J1, P, 3, 25, { ledger_type: 'escrow', ledger_status: 'completed', transaction_id: id(401), stripe_payment_intent_id: 'pi_secret' }),
  ev(`completion.submitted:${SUB}:0`, 'completion.submitted', 'app', J1, H1, 10, null, { submission_id: SUB, revision: 0 }),
  ev(`completion.revision_requested:${SUB}:0`, 'completion.revision_requested', 'app', J1, null, 11, null, { submission_id: SUB, from: 'pending', to: 'revision_requested' }),
  ev(`completion.submitted:${SUB}:1`, 'completion.submitted', 'app', J1, H1, 12, null, { submission_id: SUB, revision: 1 }),
  ev(`dispute.opened:${id(501)}`, 'dispute.opened', 'app', J1, P, 13, 25, { dispute_id: id(501), reason: 'SECRET DISPUTE REASON' }),
  ev(`report.filed:${id(601)}`, 'moderation.report_filed', 'app', J1, S, 14, null, { report_id: id(601), content_type: 'bounty', reason: 'SECRET REPORT REASON' }),
  ev(`backfill:approved:${J1}`, 'completion.approved', 'inferred', J1, null, 15, null, { submission_id: SUB, backfilled: true }),
  ev(`completion.approved:${SUB}:1`, 'completion.approved', 'app', J1, null, 17, null, { submission_id: SUB, from: 'pending', to: 'approved' }),
  ev(`wallet:${id(402)}:release:pending`, 'payment.released', 'app', J1, H1, 16, 23.75, { ledger_type: 'release', ledger_status: 'pending', transaction_id: id(402) }),
  ev(`wallet:${id(402)}:release:completed`, 'payment.released', 'app', J1, H1, 16, 23.75, { ledger_type: 'release', ledger_status: 'completed', transaction_id: id(402) }),
  // ^ As on staging: the release is written a moment BEFORE the approval.
  // A backfill's guess at money must never be shown.
  ev(`backfill:refund:${J1}`, 'payment.refunded', 'inferred', J1, P, 18, 25, { ledger_status: 'completed', backfilled: true }),
  // J2: someone else's job.
  ev(`bounty.posted:${J2}`, 'bounty.posted', 'app', J2, P2, 0, 30, {}),
  // J3: v2 money on bounty_payments.
  ev(`bounty.posted:${J3}`, 'bounty.posted', 'app', J3, P, 0, 40, { funding_mode: 'at_post' }),
  ev(`bounty_payment.authorized:${id(701)}`, 'payment.record_authorized', 'app', J3, P, 0, 40, { bounty_payment_id: id(701), hunter_id: null }),
  ev(`application.accepted:${id(303)}`, 'application.accepted', 'app', J3, P, 5, null, { request_id: id(303), hunter_id: H1, poster_id: P }),
  ev(`bounty_payment.captured:${id(701)}`, 'payment.record_captured', 'app', J3, P, 5, 40, { bounty_payment_id: id(701), hunter_id: H1 }),
  ev(`bounty_payment.released:${id(701)}`, 'payment.record_released', 'app', J3, P, 20, 40, { bounty_payment_id: id(701), hunter_id: H1, platform_fee_amount: 2 }),
  // J5: hired, then cancelled; the refund is logged before the cancel.
  ev(`bounty.posted:${J5}`, 'bounty.posted', 'app', J5, P, 0, 20, {}),
  ev(`application.accepted:${id(304)}`, 'application.accepted', 'app', J5, P, 1, null, { request_id: id(304), hunter_id: H1, poster_id: P }),
  ev(`wallet:${id(403)}:escrow:completed`, 'payment.escrow_funded', 'app', J5, P, 1, 20, { ledger_status: 'completed' }),
  ev(`wallet:${id(404)}:refund:completed`, 'payment.refunded', 'app', J5, P, 30, 20, { ledger_status: 'completed' }),
  ev(`bounty.cancelled:${J5}`, 'bounty.cancelled', 'app', J5, P, 31, 20, { by_poster: true }),
];

async function setup({ migrate }) {
  const db = await PGlite.create();
  await db.exec(SCHEMA);
  await db.query(
    `INSERT INTO public.bounties (id, poster_id, accepted_by, title, amount, created_at) VALUES
       ($1, $2, $3, 'Rake the yard', 25, $9), ($4, $5, NULL, 'Other job', 30, $9),
       ($6, $2, $3, 'Paint the fence', 40, $9), ($7, $2, NULL, 'Old job', 15, $8),
       ($10, $2, $3, 'Walk the dog', 20, $9)`,
    [J1, P, H1, J2, P2, J3, J4, '2026-01-02T09:00:00Z', T(0), J5],
  );
  for (const e of EVENTS) {
    await db.query(
      `INSERT INTO public.bounty_events (event_key, event_type, source, bounty_id, actor_id, occurred_at, amount, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [e.key, e.type, e.source, e.bounty, e.actor, e.at, e.amount, JSON.stringify(e.meta)],
    );
  }
  if (migrate) await db.exec(MIGRATION);
  return db;
}

/** Run one statement as an API role with the given JWT claims. Errors are returned, not thrown. */
async function as(db, role, claims, sql, params = []) {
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
const story = (db, uid, job) =>
  as(db, 'authenticated', { sub: uid, role: 'authenticated' }, 'SELECT * FROM public.get_job_story($1)', [job]);
const kinds = (r) => (r.rows ?? []).map((x) => x.kind + (x.revision != null ? `#${x.revision}` : ''));
const num = (v) => (v == null ? null : Number(v));

async function suite(db) {
  const results = [];
  const check = (name, ok, detail) => results.push({ name, ok: Boolean(ok), detail });

  // ── Poster ────────────────────────────────────────────────────────────────
  const p = await story(db, P, J1);
  check('poster: reads the story', !p.error && p.rows.length > 0, p.error);
  check(
    'poster: the whole loop, in order',
    JSON.stringify(kinds(p)) ===
      JSON.stringify(['posted', 'offer', 'offer', 'chosen', 'paid_in', 'submitted#0', 'sent_back#0', 'submitted#1', 'reported', 'approved', 'paid']),
    kinds(p).join(','),
  );
  const pRows = p.rows ?? [];
  check('poster: seq is 1..n', pRows.every((r, i) => r.seq === i + 1));
  check(
    'poster: the chosen offer is "helper", the other offer has no identity',
    JSON.stringify(pRows.filter((r) => r.kind === 'offer').map((r) => r.actor)) === JSON.stringify(['helper', null]),
  );
  check('poster: "chosen" and "reported" were by you', pRows.find((r) => r.kind === 'chosen')?.actor === 'you' && pRows.find((r) => r.kind === 'reported')?.actor === 'you');
  check('poster: held amount is the ledger amount', num(pRows.find((r) => r.kind === 'paid_in')?.amount) === 25);
  check('poster: paid has no amount (the helper\'s figure)', pRows.find((r) => r.kind === 'paid')?.amount == null);
  check(
    'poster: "paid" sorts after "approved" though the ledger wrote it first, and keeps its own time',
    kinds(p).indexOf('paid') === kinds(p).indexOf('approved') + 1 &&
      new Date(pRows.find((r) => r.kind === 'paid')?.occurred_at).toISOString() === new Date(T(16)).toISOString(),
  );
  check('poster: release logged pending+completed shows once', pRows.filter((r) => r.kind === 'paid').length === 1);
  check(
    'poster: approval prefers the app row over the backfill',
    pRows.filter((r) => r.kind === 'approved').length === 1 && pRows.find((r) => r.kind === 'approved')?.is_estimate === false,
  );
  check('poster: no refund (the only refund row is a backfill guess)', !pRows.some((r) => r.kind === 'refunded'));
  check('poster: a stranger\'s listing report is not shown', !pRows.some((r) => r.kind === 'reported_job'));
  check('poster: the chosen offer\'s sweep is not shown as closed', !pRows.some((r) => r.kind === 'offer_closed'));

  // ── Chosen helper ─────────────────────────────────────────────────────────
  const h = await story(db, H1, J1);
  check('chosen helper: reads the story', !h.error && h.rows.length > 0, h.error);
  check(
    'chosen helper: own offer only, then the loop',
    JSON.stringify(kinds(h)) ===
      JSON.stringify(['posted', 'offer', 'chosen', 'paid_in', 'submitted#0', 'sent_back#0', 'submitted#1', 'reported', 'approved', 'paid']),
    kinds(h).join(','),
  );
  const hRows = h.rows ?? [];
  check('chosen helper: the offer is "you"', hRows.find((r) => r.kind === 'offer')?.actor === 'you');
  check('chosen helper: "chosen" and "reported" were by the poster', hRows.find((r) => r.kind === 'chosen')?.actor === 'poster' && hRows.find((r) => r.kind === 'reported')?.actor === 'poster');
  check('chosen helper: paid is the ledger\'s release amount', num(hRows.find((r) => r.kind === 'paid')?.amount) === 23.75);

  // ── Helper whose offer was not chosen ─────────────────────────────────────
  const n = await story(db, H2, J1);
  check('not-chosen helper: own offer and its close, nothing else', !n.error && JSON.stringify(kinds(n)) === JSON.stringify(['offer', 'offer_closed']), n.error ?? kinds(n).join(','));
  check('not-chosen helper: both rows are "you" or no actor', (n.rows ?? []).every((r) => r.actor === 'you' || r.actor === null) && (n.rows ?? []).every((r) => r.amount == null));

  // ── Everyone else ─────────────────────────────────────────────────────────
  const s = await story(db, S, J1);
  check('stranger (who reported the listing): zero rows', !s.error && s.rows.length === 0, s.error ?? kinds(s).join(','));
  const o = await story(db, P, J2);
  check('poster on someone else\'s job: zero rows', !o.error && o.rows.length === 0, o.error ?? kinds(o).join(','));
  const nobody = await as(db, 'authenticated', {}, 'SELECT * FROM public.get_job_story($1)', [J1]);
  check('no uid: zero rows', !nobody.error && nobody.rows.length === 0, nobody.error);
  const anon = await as(db, 'anon', { role: 'anon' }, 'SELECT * FROM public.get_job_story($1)', [J1]);
  check('anon: cannot call it', /permission denied/i.test(anon.error ?? ''), anon.error ?? 'returned rows');
  const direct = await as(db, 'authenticated', { sub: P }, 'SELECT count(*)::int AS n FROM public.bounty_events');
  check('ledger stays admin-only for a direct read', direct.rows?.[0]?.n === 0, direct.error);
  const admin = await as(db, 'authenticated', { sub: S, app_metadata: { role: 'admin' } }, 'SELECT count(*)::int AS n FROM public.bounty_events');
  check('admin still reads the ledger directly', admin.rows?.[0]?.n === EVENTS.length, admin.error);

  // ── v2 money and old jobs ─────────────────────────────────────────────────
  const v2p = await story(db, P, J3);
  check('v2 poster: card held, chosen, paid in, paid', JSON.stringify(kinds(v2p)) === JSON.stringify(['posted', 'card_held', 'chosen', 'paid_in', 'paid']), v2p.error ?? kinds(v2p).join(','));
  const v2h = await story(db, H1, J3);
  check('v2 helper: paid has no amount (bounty_payments holds the gross)', !v2h.error && (v2h.rows ?? []).find((r) => r.kind === 'paid')?.amount == null && (v2h.rows ?? []).some((r) => r.kind === 'paid'), v2h.error);
  const old = await story(db, P, J4);
  check(
    'job with no ledger rows: posted from created_at',
    !old.error && JSON.stringify(kinds(old)) === '["posted"]' && new Date(old.rows[0].occurred_at).toISOString() === '2026-01-02T09:00:00.000Z',
    old.error ?? kinds(old).join(','),
  );

  const c5p = await story(db, P, J5);
  check('cancel: "refunded" sorts after "cancelled"', JSON.stringify(kinds(c5p)) === JSON.stringify(['posted', 'chosen', 'paid_in', 'cancelled', 'refunded']), c5p.error ?? kinds(c5p).join(','));
  check('cancel: the poster sees the refund amount', num((c5p.rows ?? []).find((r) => r.kind === 'refunded')?.amount) === 20);
  const c5h = await story(db, H1, J5);
  check('cancel: the helper sees the refund without an amount', !c5h.error && (c5h.rows ?? []).some((r) => r.kind === 'refunded') && (c5h.rows ?? []).find((r) => r.kind === 'refunded')?.amount == null, c5h.error);

  // ── Nothing private leaves ────────────────────────────────────────────────
  const everything = JSON.stringify([p, h, n, v2p, v2h, old, c5p, c5h].map((r) => r.rows ?? []));
  check('output has no ids of any kind', !UUID_RE.test(everything) && !everything.includes('pi_secret'));
  check('output has no report or dispute reasons', !/SECRET/.test(everything));
  const cols = Object.keys(pRows[0] ?? {}).sort().join(',');
  check('output columns are exactly the contract', cols === 'actor,amount,is_estimate,kind,occurred_at,revision,seq', cols);

  return results;
}

function print(label, results) {
  console.log(`\n${label}`);
  for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `  (${r.detail})` : ''}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`  ${results.length - failed}/${results.length} passed`);
  return failed;
}

const before = await setup({ migrate: false });
const beforeFailed = print('BEFORE the migration (staging today): participant checks must fail', await suite(before));

const after = await setup({ migrate: true });
const afterFailed = print('AFTER the migration: every check must pass', await suite(after));

// Rollback leaves nothing behind and the ledger as it was.
await after.exec(ROLLBACK);
const left = await after.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'get_job_story'`);
const ledger = await after.query(`SELECT count(*)::int AS n FROM public.bounty_events`);
const policies = await after.query(`SELECT count(*)::int AS n FROM pg_policies WHERE tablename = 'bounty_events'`);
const rollbackOk = left.rows[0].n === 0 && ledger.rows[0].n === EVENTS.length && policies.rows[0].n === 1;
console.log(`\nROLLBACK: ${rollbackOk ? 'PASS' : 'FAIL'}  function dropped, ${ledger.rows[0].n} ledger rows, ${policies.rows[0].n} policy`);

const mustFailBefore = beforeFailed > 0;
console.log(`\nbefore: ${beforeFailed} failing (expected > 0) | after: ${afterFailed} failing (expected 0) | rollback: ${rollbackOk ? 'ok' : 'FAILED'}`);
process.exit(mustFailBefore && afterFailed === 0 && rollbackOk ? 0 : 1);
