/* scripts/verify-application-withdrawn-event-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261227140000_application_withdrawn_event.sql (#1171)
 * on an in-process PostgreSQL (PGlite), with the real event log, its writer
 * and the real delete policy: a helper's withdrawal is recorded once, other
 * deletes are not, and a broken log never blocks a withdrawal.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-application-withdrawn-event-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8').replace(/\r\n/g, '\n');
const UP = read('supabase/migrations/20261227140000_application_withdrawn_event.sql');
const DOWN = read('supabase/rollbacks/production/20261227140000_application_withdrawn_event.down.sql');
const POLICY = read('supabase/migrations/20260928140000_keep_rejected_applications_undeletable.sql');
const CENTER = read('supabase/migrations/20260828130000_bounty_events_command_center.sql');
const cut = (from, to) => {
  const start = CENTER.indexOf(from);
  const end = CENTER.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`Not found in the command center migration: ${from}`);
  return CENTER.slice(start, end + to.length);
};

const db = await PGlite.create();
const q = async (sql, params) => (await db.query(sql, params)).rows;
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [HELPER, OTHER, POSTER, JOB, JOB2] = [id(1), id(2), id(3), id(10), id(11)];

await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
  GRANT USAGE ON SCHEMA auth TO PUBLIC;
  CREATE TYPE request_status_enum AS ENUM ('pending', 'accepted', 'rejected');
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, poster_id uuid);
  CREATE TABLE public.bounty_requests (
    id uuid PRIMARY KEY, bounty_id uuid REFERENCES public.bounties(id) ON DELETE CASCADE,
    hunter_id uuid, poster_id uuid, status request_status_enum NOT NULL DEFAULT 'pending',
    message text, created_at timestamptz NOT NULL DEFAULT now());
  ALTER TABLE public.bounty_requests ENABLE ROW LEVEL SECURITY;
  CREATE POLICY read_all ON public.bounty_requests FOR SELECT USING (true);
  GRANT SELECT, DELETE ON public.bounty_requests TO authenticated, service_role;
  GRANT SELECT, DELETE ON public.bounties TO service_role;
  INSERT INTO public.bounties VALUES ('${JOB}', '${POSTER}'), ('${JOB2}', '${POSTER}');
`);
await db.exec(cut('CREATE TABLE IF NOT EXISTS public.bounty_events (', '\n);'));
await db.exec(cut('CREATE OR REPLACE FUNCTION public.record_bounty_event(', '\n$$;'));
await db.exec(`REVOKE ALL ON public.bounty_events FROM PUBLIC, anon, authenticated;
  REVOKE ALL ON FUNCTION public.record_bounty_event(text, text, text, uuid, uuid, timestamptz, numeric, text, jsonb) FROM PUBLIC;`);
await db.exec(POLICY);

let next = 100;
const offer = async (hunter, status = 'pending', job = JOB) => {
  const rid = id(next++);
  await q(`INSERT INTO public.bounty_requests (id, bounty_id, hunter_id, poster_id, status, message)
           VALUES ($1, $2, $3, $4, $5::request_status_enum, 'my private note')`, [rid, job, hunter, POSTER, status]);
  return rid;
};
/** Deletes as the app does: signed in, through the row policies. */
const removeAs = async (uid, rid, role = 'authenticated') => {
  await db.exec(`SELECT set_config('test.uid', '${uid ?? ''}', false); SET ROLE ${role};`);
  try { return (await q('DELETE FROM public.bounty_requests WHERE id = $1 RETURNING id', [rid])).length; }
  finally { await db.exec(`RESET ROLE; SELECT set_config('test.uid', '', false);`); }
};
const events = (rid) => q(`SELECT * FROM public.bounty_events WHERE metadata ->> 'request_id' = $1`, [rid]);

const before = await offer(HELPER);
check('before: a withdrawal leaves no trace', (await removeAs(HELPER, before)) === 1 && (await events(before)).length === 0);

await db.exec(UP);
const mine = await offer(HELPER);
check('after: the withdrawal still goes through', (await removeAs(HELPER, mine)) === 1);
const [ev, ...extra] = await events(mine);
check('...and is recorded once, against the job and the helper',
  extra.length === 0 && ev?.event_type === 'application.withdrawn' && ev.source === 'app' &&
  ev.bounty_id === JOB && ev.actor_id === HELPER && ev.metadata.poster_id === POSTER, ev);
check("...without the offer's message", ev && !JSON.stringify(ev).includes('private note'));

const again = await offer(HELPER);
await removeAs(HELPER, again);
check('offering again and withdrawing again is a second event', (await events(again)).length === 1);

const theirs = await offer(HELPER);
check("someone else still can't delete the offer, and nothing is recorded",
  (await removeAs(OTHER, theirs)) === 0 && (await events(theirs)).length === 0);
const chosen = await offer(HELPER, 'accepted');
check("a chosen helper still can't withdraw, and nothing is recorded",
  (await removeAs(HELPER, chosen)) === 0 && (await events(chosen)).length === 0);

check('a backend delete is not a withdrawal', (await removeAs(null, theirs, 'service_role')) === 1 && (await events(theirs)).length === 0);
const cascaded = await offer(HELPER, 'pending', JOB2);
await db.exec(`SELECT set_config('test.uid', '${POSTER}', false);`);
await q('DELETE FROM public.bounties WHERE id = $1', [JOB2]);
await db.exec(`SELECT set_config('test.uid', '', false);`);
check('deleting the job is not a withdrawal', (await events(cascaded)).length === 0);

const callable = await q(`SELECT has_function_privilege('authenticated', 'public.trg_bounty_events_from_withdrawn_request()', 'EXECUTE') AS ok`);
check("users can't call the function", callable[0].ok === false);

await db.exec(UP);
const reapplied = await offer(HELPER);
await removeAs(HELPER, reapplied);
check('re-applying the migration does not record twice', (await events(reapplied)).length === 1);

await db.exec('ALTER TABLE public.bounty_events RENAME TO bounty_events_away');
const broken = await offer(HELPER);
check('a broken log never blocks a withdrawal', (await removeAs(HELPER, broken)) === 1);
await db.exec('ALTER TABLE public.bounty_events_away RENAME TO bounty_events');

await db.exec(DOWN);
const undone = await offer(HELPER);
check('rollback: withdrawing works and is no longer recorded; earlier rows stay',
  (await removeAs(HELPER, undone)) === 1 && (await events(undone)).length === 0 && (await events(mine)).length === 1);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
