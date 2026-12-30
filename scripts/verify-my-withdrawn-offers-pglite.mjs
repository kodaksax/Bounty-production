/* scripts/verify-my-withdrawn-offers-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261230220000_my_withdrawn_offers.sql (#1171) on an
 * in-process PostgreSQL (PGlite), with the real event log, its writer and the
 * real withdrawal trigger: a helper sees their own withdrawn offers and
 * nobody else's.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-my-withdrawn-offers-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8').replace(/\r\n/g, '\n');
const EVENT = read('supabase/migrations/20261227140000_application_withdrawn_event.sql');
const UP = read('supabase/migrations/20261230220000_my_withdrawn_offers.sql');
const DOWN = read('supabase/rollbacks/production/20261230220000_my_withdrawn_offers.down.sql');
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
const [HELPER, OTHER, POSTER] = [id(1), id(2), id(3)];
const JOBS = { open: id(10), taken: id(11), deleted: id(12), held: id(13), old: id(14), theirs: id(15) };

await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
  GRANT USAGE ON SCHEMA auth TO PUBLIC;
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, poster_id uuid, title text, status text NOT NULL DEFAULT 'open');
  CREATE TABLE public.bounty_moderation (bounty_id uuid PRIMARY KEY, state text);
  CREATE FUNCTION public.fn_moderation_state_is_held(p_state text) RETURNS boolean LANGUAGE sql IMMUTABLE AS
    $$ SELECT COALESCE(p_state IN ('flagged', 'under_review', 'hidden', 'removed'), false) $$;
  CREATE TABLE public.bounty_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, poster_id uuid,
    status text NOT NULL DEFAULT 'pending', message text, created_at timestamptz NOT NULL DEFAULT now());
  INSERT INTO public.bounties (id, poster_id, title) VALUES
    ('${JOBS.open}', '${POSTER}', 'Open job'), ('${JOBS.taken}', '${POSTER}', 'Taken job'),
    ('${JOBS.deleted}', '${POSTER}', 'Deleted job'), ('${JOBS.held}', '${POSTER}', 'Held job'),
    ('${JOBS.old}', '${POSTER}', 'Old job'), ('${JOBS.theirs}', '${POSTER}', 'Other helper job');
`);
await db.exec(cut('CREATE TABLE IF NOT EXISTS public.bounty_events (', '\n);'));
await db.exec(cut('CREATE OR REPLACE FUNCTION public.record_bounty_event(', '\n$$;'));
await db.exec('REVOKE ALL ON public.bounty_events FROM PUBLIC, anon, authenticated;');
await db.exec(EVENT);

const as = (uid) => db.exec(`SELECT set_config('test.uid', '${uid ?? ''}', false);`);
const withdraw = async (hunter, job) => {
  await as(hunter);
  await q('INSERT INTO public.bounty_requests (bounty_id, hunter_id, poster_id) VALUES ($1, $2, $3)', [job, hunter, POSTER]);
  await q('DELETE FROM public.bounty_requests WHERE bounty_id = $1 AND hunter_id = $2', [job, hunter]);
};
/** Calls it as the app does: signed in, as an ordinary role. */
const list = async (uid, role = 'authenticated') => {
  await as(uid);
  await db.exec(`SET ROLE ${role};`);
  try { return await q('SELECT * FROM public.get_my_withdrawn_offers()'); }
  finally { await db.exec('RESET ROLE;'); }
};
const titles = async (uid) => (await list(uid)).map((r) => r.title);

for (const job of [JOBS.open, JOBS.taken, JOBS.deleted, JOBS.held, JOBS.old]) await withdraw(HELPER, job);
await withdraw(OTHER, JOBS.theirs);
await q("UPDATE public.bounties SET status = 'in_progress' WHERE id = $1", [JOBS.taken]);
await q("UPDATE public.bounties SET status = 'deleted' WHERE id = $1", [JOBS.deleted]);
await q("INSERT INTO public.bounty_moderation VALUES ($1, 'under_review')", [JOBS.held]);
await q("UPDATE public.bounty_events SET occurred_at = now() - interval '31 days' WHERE bounty_id = $1", [JOBS.old]);
await q("UPDATE public.bounty_events SET occurred_at = now() - interval '1 hour' WHERE bounty_id = $1", [JOBS.open]);

await db.exec(UP);
const mine = await titles(HELPER);
check('a helper sees the offers they took back, newest first', JSON.stringify(mine) === '["Taken job","Open job"]', mine);
check('...not deleted jobs, jobs held for review, or ones over 30 days old', !mine.some((t) => /Deleted|Held|Old/.test(t)));
check("...and not another helper's", !mine.includes('Other helper job') && (await titles(OTHER)).join() === 'Other helper job');
check('the poster sees nothing here', (await titles(POSTER)).length === 0);
const [row] = await list(HELPER);
check('only the job, its title and the time come back', Object.keys(row).sort().join() === 'bounty_id,title,withdrawn_at', Object.keys(row));

await withdraw(HELPER, JOBS.open);
check('taking back a second offer on a job lists it once', (await titles(HELPER)).filter((t) => t === 'Open job').length === 1);
await q('INSERT INTO public.bounty_requests (bounty_id, hunter_id, poster_id) VALUES ($1, $2, $3)', [JOBS.open, HELPER, POSTER]);
check('offering again takes it off the list', !(await titles(HELPER)).includes('Open job'));

check('with no signed-in user it returns nothing', (await list(null)).length === 0);
const refused = await list(HELPER, 'anon').then(() => null, (e) => e.message);
check("signed-out visitors can't call it", /permission denied/.test(refused ?? ''), refused);
await as(HELPER);
await db.exec('SET ROLE authenticated;');
const log = await q('SELECT 1 FROM public.bounty_events').then(() => null, (e) => e.message);
await db.exec('RESET ROLE;');
check('the event log itself stays closed', /permission denied/.test(log ?? ''), log);

await db.exec(UP);
check('applying it twice is fine', (await titles(HELPER)).join() === 'Taken job');
await db.exec(DOWN);
const goneFn = await list(HELPER).then(() => null, (e) => e.message);
check('rollback removes it', /does not exist/.test(goneFn ?? ''), goneFn);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
