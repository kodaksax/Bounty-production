/* scripts/verify-poster-absent-close-notice-pglite.mjs
 *
 * Functional checks for
 *   supabase/migrations/20261223150000_notify_poster_when_absent_sweep_closes.sql
 * (G-03, #1196) on an in-process PostgreSQL (PGlite).
 *
 * fn_sweep_absent_posters has too many dependencies to load here, so the
 * checks replay its two bounty writes verbatim (20261211120000): an unfunded
 * bounty is archived, a funded one is only flagged. What is under test is the
 * trigger that reacts to them.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-poster-absent-close-notice-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const read = (p) => fs.readFileSync(path.resolve(REPO, p), 'utf8');
const UP = read(process.env.G03_MIGRATION || 'supabase/migrations/20261223150000_notify_poster_when_absent_sweep_closes.sql');
const DOWN = read('supabase/rollbacks/production/20261223150000_notify_poster_when_absent_sweep_closes.down.sql');
const DOWN_STAGING = read('supabase/rollbacks/staging/20261223150000_notify_poster_when_absent_sweep_closes.down.sql');

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

// The columns the trigger reads, with the production types it relies on:
// status is an enum, outbox.bounty_id is text, recipients and data are jsonb.
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TYPE bounty_status_enum AS ENUM ('open','in_progress','completed','cancelled','archived','deleted');
  CREATE TABLE public.profiles (
    id uuid PRIMARY KEY, is_internal boolean NOT NULL DEFAULT false, account_status text NOT NULL DEFAULT 'active');
  CREATE TABLE public.bounties (
    id uuid PRIMARY KEY, poster_id uuid, title text,
    status bounty_status_enum NOT NULL DEFAULT 'open',
    is_test boolean NOT NULL DEFAULT false, deleted_at timestamptz,
    is_stale boolean DEFAULT false, stale_reason text, stale_detected_at timestamptz);
  CREATE TABLE public.bounty_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid NOT NULL, status text NOT NULL DEFAULT 'pending',
    rejection_source text);
  CREATE TABLE public.notifications_outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(),
    status text NOT NULL DEFAULT 'pending', bounty_id text, recipients jsonb, title text, body text, data jsonb);
`);

let n = 0;
const uuid = () => `20000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

async function poster({ internal = false, account = 'active' } = {}) {
  const id = uuid();
  await q(`INSERT INTO profiles (id, is_internal, account_status) VALUES ($1, $2, $3)`, [id, internal, account]);
  return id;
}
async function bounty(posterId, { title = 'Clean my Airbnb', test = false, deleted = false, offers = {} } = {}) {
  const id = uuid();
  await q(`INSERT INTO bounties (id, poster_id, title, is_test, deleted_at) VALUES ($1, $2, $3, $4, $5)`,
    [id, posterId, title, test, deleted ? new Date().toISOString() : null]);
  for (const [source, count] of Object.entries(offers)) {
    for (let i = 0; i < count; i++) {
      await q(`INSERT INTO bounty_requests (bounty_id, status, rejection_source) VALUES ($1, 'rejected', $2)`, [id, source]);
    }
  }
  return id;
}
// fn_sweep_absent_posters, verbatim: an unfunded bounty is archived ...
const sweepArchive = (id) => q(
  `UPDATE public.bounties SET status = 'archived', is_stale = true, stale_reason = 'poster_absent', stale_detected_at = now() WHERE id = $1`, [id]);
// ... a funded one is only flagged and stays open.
const sweepFlag = (id) => q(
  `UPDATE public.bounties SET is_stale = true, stale_reason = 'poster_absent', stale_detected_at = now() WHERE id = $1`, [id]);
const outbox = async (id) => (await q(`SELECT * FROM notifications_outbox WHERE bounty_id = $1`, [id])).rows;
const statusOf = async (id) => (await q(`SELECT status::text AS s FROM bounties WHERE id = $1`, [id])).rows[0].s;

await db.exec(UP);

// ── What the poster is sent ──────────────────────────────────────────────────
console.log('\nThe notice');
{
  const p = await poster();
  const b = await bounty(p, { offers: { system_poster_absent: 2, system_expiry: 1 } });
  await sweepArchive(b);
  const rows = await outbox(b);
  check('one outbox row for the poster', rows.length === 1 && JSON.stringify(rows[0].recipients) === JSON.stringify([p]), rows);
  const r = rows[0] ?? {};
  check('type stale_bounty, reason poster_absent, the bounty and the offer count',
    r.data?.type === 'stale_bounty' && r.data?.reason === 'poster_absent' && r.data?.bountyId === b && r.data?.offersClosed === 3, r.data);
  check('title names the job', r.title === 'We closed "Clean my Airbnb"', r.title);
  check('several offers: plural, points to Repost this bounty',
    /^3 people offered to do it, but their offers closed before you answered/.test(r.body) && /Repost this bounty/.test(r.body), r.body);
  check('the bounty itself is archived', (await statusOf(b)) === 'archived');
}
{
  const b = await bounty(await poster(), { offers: { system_expiry: 1 } });
  await sweepArchive(b);
  check('one offer: singular', /^1 person offered to do it, but the offer closed/.test((await outbox(b))[0]?.body ?? ''));
}
{
  const b = await bounty(await poster());
  await sweepArchive(b);
  check('no offers: says so and does not claim anyone offered', /^It had no offers yet/.test((await outbox(b))[0]?.body ?? ''));
}
{
  const b = await bounty(await poster(), { offers: { poster: 4, system_bounty_closed: 2 } });
  await sweepArchive(b);
  const r = (await outbox(b))[0];
  check('offers the poster rejected or that closed for another reason are not counted', r?.data?.offersClosed === 0, r?.data);
}
{
  const b = await bounty(await poster(), { title: '  ' });
  await sweepArchive(b);
  check('a blank title falls back to "your job"', (await outbox(b))[0]?.title === 'We closed "your job"');
}
{
  const long = 'x'.repeat(100);
  const b = await bounty(await poster(), { title: long });
  await sweepArchive(b);
  const t = (await outbox(b))[0]?.title ?? '';
  check('a long title is cut to 60 characters with an ellipsis', t === `We closed "${'x'.repeat(59)}…"`, t);
}

// ── Who is never told ────────────────────────────────────────────────────────
console.log('\nSkipped');
for (const [name, p, opts] of [
  ['a test bounty', await poster(), { test: true }],
  ['an internal poster', await poster({ internal: true }), {}],
  ['a suspended poster', await poster({ account: 'suspended' }), {}],
  ['a banned poster', await poster({ account: 'banned' }), {}],
  ['a soft-deleted bounty', await poster(), { deleted: true }],
]) {
  const b = await bounty(p, opts);
  await sweepArchive(b);
  check(`${name}: archived, no notice`, (await statusOf(b)) === 'archived' && (await outbox(b)).length === 0);
}
{
  const b = await bounty(null);
  await sweepArchive(b);
  check('a bounty with no poster: archived, no notice', (await statusOf(b)) === 'archived' && (await outbox(b)).length === 0);
}

// ── Only the sweep's own write ───────────────────────────────────────────────
console.log('\nOnly the sweep closing it');
{
  // The sweep flags a funded bounty and leaves it open; stale_reason stays
  // 'poster_absent' for good. The poster comes back and archives it.
  const b = await bounty(await poster());
  await sweepFlag(b);
  check('flagging a funded bounty sends nothing', (await outbox(b)).length === 0);
  await q(`UPDATE bounties SET status = 'archived' WHERE id = $1`, [b]);
  check('a later archive by the poster or an admin sends nothing', (await outbox(b)).length === 0, await outbox(b));
}
{
  // Account deletion (20261216120000) archives every open job with a bare
  // status write, flagged or not.
  const b = await bounty(await poster());
  await sweepFlag(b);
  await q(`UPDATE bounties SET status = 'archived' WHERE poster_id = (SELECT poster_id FROM bounties WHERE id = $1) AND status IN ('open', 'in_progress')`, [b]);
  check('account deletion archiving a flagged bounty sends nothing', (await statusOf(b)) === 'archived' && (await outbox(b)).length === 0);
}
{
  // The funds were refunded since the flag, a new offer arrived, and the next
  // sweep archives it: that IS the sweep closing it.
  const b = await bounty(await poster(), { offers: { system_poster_absent: 1 } });
  await sweepFlag(b);
  await q(`UPDATE bounties SET stale_detected_at = stale_detected_at - interval '2 days' WHERE id = $1`, [b]);
  await sweepArchive(b);
  check('a flagged bounty the sweep later archives gets its notice', (await outbox(b)).length === 1);
}
{
  // Plain archive by the poster: stale_reason was never set.
  const b = await bounty(await poster());
  await q(`UPDATE bounties SET status = 'archived' WHERE id = $1`, [b]);
  check('an ordinary archive sends nothing', (await outbox(b)).length === 0);
}
{
  // Another column changing on an archived row must not re-send.
  const b = await bounty(await poster());
  await sweepArchive(b);
  await q(`UPDATE bounties SET title = 'renamed' WHERE id = $1`, [b]);
  check('editing an archived bounty does not send again', (await outbox(b)).length === 1);
}

// ── Once per bounty ──────────────────────────────────────────────────────────
console.log('\nOnce per bounty');
{
  const b = await bounty(await poster());
  await sweepArchive(b);
  await q(`UPDATE bounties SET status = 'open' WHERE id = $1`, [b]);   // reopened
  await q(`UPDATE bounties SET stale_detected_at = stale_detected_at - interval '1 day' WHERE id = $1`, [b]);
  await sweepArchive(b);                                               // swept again
  check('reopened and swept again: still one notice', (await outbox(b)).length === 1, await outbox(b));
}

// ── A failed notice never blocks the sweep ───────────────────────────────────
console.log('\nFailure isolation');
{
  await db.exec(`ALTER TABLE notifications_outbox ADD CONSTRAINT g03_force_failure CHECK (title NOT LIKE 'We closed "FAIL%')`);
  const b = await bounty(await poster(), { title: 'FAIL please' });
  let threw = null;
  try { await sweepArchive(b); } catch (e) { threw = String(e.message ?? e); }
  check('the archive still succeeds when the notice cannot be written', threw === null && (await statusOf(b)) === 'archived', threw);
  check('and no notice is left behind', (await outbox(b)).length === 0);
  await db.exec(`ALTER TABLE notifications_outbox DROP CONSTRAINT g03_force_failure`);
}

// ── Who can call it ──────────────────────────────────────────────────────────
console.log('\nGrants');
for (const role of ['anon', 'authenticated', 'public']) {
  const r = await q(`SELECT has_function_privilege($1, 'public.fn_notify_poster_on_absent_close()', 'EXECUTE') AS ok`, [role]);
  check(`${role} cannot execute the trigger function`, r.rows[0].ok === false);
}
{
  const r = await q(`SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'fn_notify_poster_on_absent_close'`);
  check('SECURITY DEFINER with a fixed search_path', r.rows[0]?.prosecdef === true && /search_path/.test(String(r.rows[0]?.proconfig)), r.rows[0]);
}

// ── Rollback ─────────────────────────────────────────────────────────────────
console.log('\nRollback');
check('both rollback files are identical', DOWN === DOWN_STAGING);
await db.exec(DOWN);
{
  const t = await q(`SELECT count(*)::int AS c FROM pg_trigger WHERE tgname = 'trg_bounties_notify_poster_on_absent_close'`);
  const f = await q(`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'fn_notify_poster_on_absent_close'`);
  check('the trigger and the function are gone', t.rows[0].c === 0 && f.rows[0].c === 0);
  const b = await bounty(await poster());
  await sweepArchive(b);
  check('after rollback an archive still works and sends nothing', (await statusOf(b)) === 'archived' && (await outbox(b)).length === 0);
}
await db.exec(DOWN);   // IF EXISTS: safe to run twice
check('the rollback can be run twice', true);

console.log(`\n${pass} of ${pass + fail} checks pass`);
process.exit(fail ? 1 : 0);
