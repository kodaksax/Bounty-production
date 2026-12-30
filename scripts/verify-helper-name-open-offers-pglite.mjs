/* scripts/verify-helper-name-open-offers-pglite.mjs
 *
 * Runs 20261230210000_helper_name_reaches_open_offers.sql (#1152) on an
 * in-process PostgreSQL (PGlite). An UPDATE on a bounty_requests row is what
 * Realtime turns into the event the poster's offers list listens to, so the
 * checks look at which rows a profile edit updates:
 *   - a new username, display name or photo updates the helper's pending
 *     offers on open jobs, and nobody else's
 *   - decided offers, closed jobs and unrelated or no-op edits update nothing
 *   - updated_at stays put on these writes and still moves on every other
 *   - an offer that can't be written blocks neither the rename nor the rest
 *   - clients cannot call the function
 * The checks also run without the migration, and after its rollback, to show
 * the defect.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-helper-name-open-offers-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const NAME = '20261230210000_helper_name_reaches_open_offers';
const read = rel => fs.readFileSync(path.join(REPO, rel), 'utf8');
const UP = read(`supabase/migrations/${NAME}.sql`);
const DOWN = read(`supabase/rollbacks/production/${NAME}.down.sql`);

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HELPER = id(1), OTHER = id(2);
const OPEN1 = id(11), OPEN2 = id(12), CLOSED = id(13);
const R_OPEN1 = id(21), R_OPEN2 = id(22), R_REJECTED = id(23), R_CLOSED = id(24), R_OTHER = id(25);

const db = new PGlite();
await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TYPE request_status AS ENUM ('pending', 'accepted', 'rejected');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, username text NOT NULL, display_name text, avatar text, about text);
CREATE TABLE public.bounties (id uuid PRIMARY KEY, status text NOT NULL);
CREATE TABLE public.bounty_requests (
  id uuid PRIMARY KEY, bounty_id uuid, hunter_id uuid, status request_status NOT NULL, message text,
  updated_at timestamptz NOT NULL DEFAULT '2026-01-01');
CREATE TRIGGER trg_bounty_requests_updated_at BEFORE UPDATE ON public.bounty_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
-- What Realtime would send.
CREATE TABLE public.events (n serial, request_id uuid);
CREATE FUNCTION public.log_event() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN INSERT INTO public.events (request_id) VALUES (NEW.id); RETURN NULL; END $$;
CREATE TRIGGER realtime_stand_in AFTER UPDATE ON public.bounty_requests
  FOR EACH ROW EXECUTE FUNCTION public.log_event();
INSERT INTO public.profiles VALUES ('${HELPER}', 'maya'), ('${OTHER}', 'sam');
INSERT INTO public.bounties VALUES ('${OPEN1}', 'open'), ('${OPEN2}', 'open'), ('${CLOSED}', 'completed');
INSERT INTO public.bounty_requests (id, bounty_id, hunter_id, status, message) VALUES
  ('${R_OPEN1}', '${OPEN1}', '${HELPER}', 'pending', 'ok'),
  ('${R_OPEN2}', '${OPEN2}', '${HELPER}', 'pending', 'ok'),
  ('${R_REJECTED}', '${OPEN1}', '${HELPER}', 'rejected', 'ok'),
  ('${R_CLOSED}', '${CLOSED}', '${HELPER}', 'pending', 'ok'),
  ('${R_OTHER}', '${OPEN1}', '${OTHER}', 'pending', 'ok');
`);

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
};
const eventsFrom = async sql => {
  await db.exec('TRUNCATE public.events');
  await db.exec(sql);
  return (await db.query('SELECT request_id FROM public.events ORDER BY request_id')).rows.map(r => r.request_id);
};
const edit = set => eventsFrom(`UPDATE public.profiles SET ${set} WHERE id = '${HELPER}'`);
const untouched = async () =>
  (await db.query("SELECT count(*)::int AS n FROM public.bounty_requests WHERE updated_at = '2026-01-01'")).rows[0].n;

check('without the migration a rename sends nothing (the defect)', await edit("username = 'maya0'"), []);

await db.exec(UP);
await db.exec(UP); // safe to run twice
check('a new username reaches the pending offers on open jobs', await edit("username = 'maya1'"), [R_OPEN1, R_OPEN2]);
check('a new display name does too', await edit("display_name = 'Maya R'"), [R_OPEN1, R_OPEN2]);
check('a new photo does too', await edit("avatar = 'a.jpg'"), [R_OPEN1, R_OPEN2]);
check('a removed photo does too', await edit('avatar = NULL'), [R_OPEN1, R_OPEN2]);
check('an unrelated edit sends nothing', await edit("about = 'hi'"), []);
check('saving the same name sends nothing', await edit("username = 'maya1'"), []);
check('updated_at did not move on any offer', await untouched(), 5);

await db.exec(`UPDATE public.bounty_requests SET message = 'new' WHERE id = '${R_OTHER}'`);
check('updated_at still moves on an ordinary update', await untouched(), 4);

await db.exec(`ALTER TABLE public.bounty_requests ADD CONSTRAINT short CHECK (length(message) < 5) NOT VALID;
  ALTER TABLE public.bounty_requests DISABLE TRIGGER USER; ALTER TABLE public.bounty_requests DROP CONSTRAINT short;
  UPDATE public.bounty_requests SET message = 'too long' WHERE id = '${R_OPEN1}';
  ALTER TABLE public.bounty_requests ADD CONSTRAINT short CHECK (length(message) < 5) NOT VALID;
  ALTER TABLE public.bounty_requests ENABLE TRIGGER USER;`);
check('an offer that breaks an old rule is skipped, the rest still go', await edit("username = 'maya2'"), [R_OPEN2]);
check('and the rename itself is saved',
  (await db.query(`SELECT username FROM public.profiles WHERE id = '${HELPER}'`)).rows[0].username, 'maya2');

check('clients cannot call the function', (await db.query(`SELECT
  has_function_privilege('anon', 'public.trg_profiles_touch_open_offers()', 'EXECUTE') AS a,
  has_function_privilege('authenticated', 'public.trg_profiles_touch_open_offers()', 'EXECUTE') AS b`)).rows[0],
  { a: false, b: false });

await db.exec(DOWN);
check('after the rollback a rename sends nothing', await edit("username = 'maya3'"), []);
await db.exec(`UPDATE public.bounty_requests SET message = 'x' WHERE id = '${R_OPEN2}'`);
check('and updated_at still moves', await untouched(), 3);

await db.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
