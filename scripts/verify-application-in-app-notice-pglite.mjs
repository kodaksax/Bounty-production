/* scripts/verify-application-in-app-notice-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261215130000_application_in_app_notice.sql
 *
 * Runs the same assertions twice: on the rollback's function (what is live
 * before the migration), where the notice checks must FAIL, then on the
 * migration, where everything must pass.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-application-in-app-notice-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const NAME = '20261215130000_application_in_app_notice';
const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/${NAME}.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${NAME}.down.sql`, 'utf8');
// The bundling helper exactly as the repo defines it.
const BUNDLING = fs
  .readFileSync(`${REPO}/supabase/migrations/20260725110000_notification_bundling_and_archive.sql`, 'utf8')
  .replace(/\r\n/g, '\n')
  .match(/CREATE OR REPLACE FUNCTION public\.enqueue_bundled_notification[\s\S]*?\n\$\$;/)[0];

const uuid = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const POSTER = uuid(1);
const QUIET = uuid(2); // turned marketplace in-app notices off
const [JORDAN, SAM, NAMELESS] = [uuid(11), uuid(12), uuid(13)];
const [COUCH, UNTITLED, QUIET_JOB] = [uuid(101), uuid(102), uuid(103)];

const SCHEMA = `
CREATE TYPE public.request_status_enum AS ENUM ('pending', 'accepted', 'rejected');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, username text);
CREATE TABLE public.bounties (id uuid PRIMARY KEY, title text, poster_id uuid, user_id uuid);
CREATE TABLE public.bounty_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, poster_id uuid,
  status public.request_status_enum DEFAULT 'pending', UNIQUE (bounty_id, hunter_id)
);
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, type text NOT NULL, category text,
  title text, body text, data jsonb, read boolean NOT NULL DEFAULT false, count integer NOT NULL DEFAULT 1,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE public.notifications_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipients jsonb, title text, body text, data jsonb,
  bounty_id text, status text DEFAULT 'pending', scheduled_at timestamptz, updated_at timestamptz,
  bundle_key text, count integer NOT NULL DEFAULT 1, created_at timestamptz DEFAULT now()
);
CREATE TABLE public.notification_channel_preferences (user_id uuid, category text, channel text, enabled boolean);
CREATE FUNCTION public.fn_job_poster_first_name(p_bounty_id uuid) RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT split_part(p.username, ' ', 1) FROM public.bounties b JOIN public.profiles p ON p.id = b.poster_id WHERE b.id = p_bounty_id $$;
${BUNDLING}
INSERT INTO public.profiles VALUES ('${POSTER}', 'Rob W'), ('${QUIET}', 'Quinn'),
  ('${JORDAN}', 'Jordan'), ('${SAM}', 'Sam'), ('${NAMELESS}', '@user_unknown');
INSERT INTO public.bounties VALUES ('${COUCH}', 'Move a couch', '${POSTER}', '${POSTER}'),
  ('${UNTITLED}', '  ', '${POSTER}', '${POSTER}'), ('${QUIET_JOB}', 'Quiet job', '${QUIET}', '${QUIET}');
INSERT INTO public.notification_channel_preferences VALUES ('${QUIET}', 'marketplace', 'in_app', false);
`;
const TRIGGER = `CREATE TRIGGER trg_bounty_request_notification AFTER INSERT OR UPDATE ON public.bounty_requests
  FOR EACH ROW EXECUTE FUNCTION public.handle_bounty_request_notification();`;

async function run(label, functionSql) {
  const db = await PGlite.create();
  const results = [];
  const check = (name, ok, got) => {
    results.push({ name, ok: !!ok });
    console.log(`${ok ? 'ok  ' : 'FAIL'} [${label}] ${name}${ok ? '' : `  got ${JSON.stringify(got)}`}`);
  };
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  const apply = async (bounty, hunter, poster = POSTER) =>
    (await rows(`INSERT INTO bounty_requests (bounty_id, hunter_id, poster_id) VALUES ($1,$2,$3) RETURNING id`, [bounty, hunter, poster]))[0].id;

  await db.exec(SCHEMA);
  await db.exec(functionSql);
  await db.exec(TRIGGER);

  const first = await apply(COUCH, JORDAN);
  let notices = await rows(`SELECT * FROM notifications WHERE user_id = $1`, [POSTER]);
  check('notice: written with the application, before any worker runs', notices.length === 1, notices);
  const n = notices[0] ?? {};
  check('notice: names the person and the bounty', n.body === 'Jordan is interested in your bounty “Move a couch”.', n.body);
  check('notice: unread, and carries the ids the app opens it with',
    n.read === false && n.type === 'application' && n.category === 'marketplace' && n.data?.requestId === first && n.data?.bountyId === COUCH && n.data?.hunterId === JORDAN, n);

  const second = await apply(COUCH, SAM);
  notices = await rows(`SELECT data->>'requestId' AS r FROM notifications WHERE user_id = $1`, [POSTER]);
  check('notice: a burst gets one each', notices.length === 2 && new Set(notices.map(x => x.r)).size === 2 && notices.some(x => x.r === second), notices);

  let out = await rows(`SELECT * FROM notifications_outbox WHERE data->>'type' = 'application'`);
  check('push: the burst is still one bundled push', out.length === 1 && out[0].count === 2, out);
  check('push: text names nobody', out[0]?.body === 'Someone applied to your bounty: Move a couch' && !/Jordan|Sam/.test(JSON.stringify(out)), out[0]);
  check('notice: the worker is told not to write another', out[0]?.data?.skipInApp === true, out[0]?.data);

  await apply(UNTITLED, NAMELESS);
  notices = await rows(`SELECT body FROM notifications WHERE data->>'bountyId' = $1`, [UNTITLED]);
  check('notice: a placeholder name and a blank title are never shown', notices[0]?.body === 'Someone is interested in your bounty.', notices);

  await apply(QUIET_JOB, JORDAN, QUIET);
  notices = await rows(`SELECT 1 FROM notifications WHERE user_id = $1`, [QUIET]);
  out = await rows(`SELECT data FROM notifications_outbox WHERE bounty_id = $1`, [QUIET_JOB]);
  check('off: no notice when the poster turned them off, push still queued', notices.length === 0 && out.length === 1 && out[0].data.skipInApp === undefined, out);

  let duplicate = null;
  await apply(COUCH, JORDAN).catch(e => { duplicate = e; });
  const total = (await rows(`SELECT count(*)::int AS c FROM notifications WHERE data->>'hunterId' = $1 AND data->>'bountyId' = $2`, [JORDAN, COUCH]))[0].c;
  check('a refused repeat application leaves no extra notice', duplicate && total <= 1, total);

  const before = (await rows(`SELECT count(*)::int AS c FROM notifications`))[0].c;
  await db.query(`UPDATE bounty_requests SET status = 'accepted' WHERE id = $1`, [first]);
  const accepted = await rows(`SELECT title, body FROM notifications_outbox WHERE data->>'type' = 'acceptance'`);
  const after = (await rows(`SELECT count(*)::int AS c FROM notifications`))[0].c;
  check('acceptance: unchanged', accepted.length === 1 && accepted[0].body === "Rob chose you for 'Move a couch'. Next: message Rob to agree a day and time." && after === before, accepted);

  // The notice failing must not cost the hunter their application.
  await db.exec(`ALTER TABLE notifications ADD CONSTRAINT broken CHECK (type <> 'application') NOT VALID`);
  await db.exec(`DELETE FROM notifications_outbox`);
  let failed = null;
  const third = await apply(COUCH, NAMELESS).catch(e => { failed = e; return null; });
  out = await rows(`SELECT data FROM notifications_outbox`);
  check('a notice that fails never blocks the application', third && !failed, failed?.message);
  check('...and is left to the worker', out.length === 1 && out[0].data.skipInApp === undefined, out);

  await db.close();
  return results;
}

const old = await run('before', ROLLBACK);
const now = await run('after', MIGRATION);

const reproduced = old.filter(r => r.name.startsWith('notice:')).every(r => !r.ok);
const unchanged = old.filter(r => !r.name.startsWith('notice:')).every(r => r.ok);
const passed = now.every(r => r.ok);
console.log(`\nbefore: the defect ${reproduced ? 'reproduces' : 'DOES NOT REPRODUCE'}; everything else ${unchanged ? 'passes' : 'FAILS'}`);
console.log(`after: ${now.filter(r => r.ok).length}/${now.length} pass`);
process.exit(reproduced && unchanged && passed ? 0 : 1);
