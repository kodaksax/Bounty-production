/* scripts/verify-bounty-visibility-broadcast-pglite.mjs
 *
 * Runs two migrations on an in-process PostgreSQL (PGlite):
 *
 *  20261223170000_bounty_visibility_broadcast.sql (#1151)
 *   - a listing that becomes held (flagged/under_review/hidden/removed) or
 *     released sends its id once on `bounty-visibility`, only while open
 *   - moves between two held states, or two visible ones, send nothing
 *   - suspending or banning a poster sends their open listings; reinstating
 *     sends them again; other profile edits send nothing
 *   - a broken realtime.send never blocks the moderation write
 *   - clients cannot call the broadcast function
 *
 *  20261223160000_moderation_sweep_runs_index_retention.sql (#1230)
 *   - the run_at index exists, and the daily prune drops sweep runs older
 *     than 90 days while every earlier prune rule still applies
 *
 * Each migration's checks run first without it (or after its rollback) to show
 * the defect, then with it, then after the rollback again.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-bounty-visibility-broadcast-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const read = rel => fs.readFileSync(path.join(REPO, rel), 'utf8');
const VIS_UP = read('supabase/migrations/20261223170000_bounty_visibility_broadcast.sql');
const VIS_DOWN = read('supabase/rollbacks/production/20261223170000_bounty_visibility_broadcast.down.sql');
const RET_UP = read('supabase/migrations/20261223160000_moderation_sweep_runs_index_retention.sql');
const RET_DOWN = read('supabase/rollbacks/production/20261223160000_moderation_sweep_runs_index_retention.down.sql');

const POSTER = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000b1';
const OPEN1 = '00000000-0000-4000-8000-000000000001';
const OPEN2 = '00000000-0000-4000-8000-000000000002';
const DONE = '00000000-0000-4000-8000-000000000003';
const ELSE = '00000000-0000-4000-8000-000000000004'; // OTHER's open listing

const BASE = `
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
-- Supabase grants new functions to the client roles by default; the migration
-- has to take that away itself.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;

-- realtime.send records what it was asked to send.
CREATE SCHEMA realtime;
CREATE TABLE realtime.sent (n serial PRIMARY KEY, payload jsonb, event text, topic text, private boolean);
CREATE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true)
RETURNS void LANGUAGE sql AS $$ INSERT INTO realtime.sent (payload, event, topic, private) VALUES ($1, $2, $3, $4) $$;

CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, username text,
  account_status text NOT NULL DEFAULT 'active' CHECK (account_status IN ('active', 'suspended', 'banned')));
CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, poster_id uuid, user_id uuid, status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.bounty_moderation (
  bounty_id uuid PRIMARY KEY, state text NOT NULL, notes text,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE TRIGGER trg_bounty_moderation_updated_at BEFORE UPDATE ON public.bounty_moderation
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- What fn_prune_job_health touches (20261021230000).
CREATE TABLE public.job_health (id serial PRIMARY KEY, job_name text, beat_at timestamptz);
CREATE TABLE public.ops_smoke_checks (id serial PRIMARY KEY, requested_at timestamptz);
CREATE TABLE public.ops_alerts (id serial PRIMARY KEY, resolved_at timestamptz);
CREATE TABLE public.ops_http_requests (id serial PRIMARY KEY, created_at timestamptz);
CREATE TABLE public.admin_alert_deliveries (id serial PRIMARY KEY, created_at timestamptz);
CREATE TABLE public.moderation_sweep_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_at timestamptz NOT NULL DEFAULT now(),
  succeeded boolean NOT NULL DEFAULT true);
CREATE TABLE public.job_health_expectations (job_name text PRIMARY KEY, description text);
INSERT INTO public.job_health_expectations VALUES ('job-health-retention-daily', 'old');

INSERT INTO public.profiles (id) VALUES ('${POSTER}'), ('${OTHER}');
INSERT INTO public.bounties (id, poster_id, user_id, status, created_at) VALUES
  ('${OPEN1}', '${POSTER}', '${POSTER}', 'open', now() - interval '2 days'),
  ('${OPEN2}', NULL, '${POSTER}', 'open', now() - interval '1 day'),
  ('${DONE}', '${POSTER}', '${POSTER}', 'completed', now() - interval '3 days'),
  ('${ELSE}', '${OTHER}', '${OTHER}', 'open', now());
`;

// The prune function exactly as production has it (20261021230000).
const PRUNE_BEFORE = RET_DOWN.slice(RET_DOWN.indexOf('CREATE OR REPLACE FUNCTION'), RET_DOWN.indexOf('UPDATE public.job_health_expectations'));

let failures = 0;
let passes = 0;
const check = (label, ok, detail = '') => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? `\n      ${detail}` : ''}`);
};

const db = await PGlite.create();
await db.exec(BASE);
await db.exec(PRUNE_BEFORE);

const rows = async (sql, params) => (await db.query(sql, params)).rows;
const sentSince = async n => rows('SELECT payload, event, topic, private FROM realtime.sent WHERE n > $1 ORDER BY n', [n]);
const mark = async () => (await rows('SELECT coalesce(max(n), 0) AS n FROM realtime.sent'))[0].n;
const ids = s => s.flatMap(x => x.payload.ids).sort();
const reset = async () => {
  await db.exec(`DELETE FROM public.bounty_moderation; UPDATE public.profiles SET account_status = 'active';`);
};

// ---------------------------------------------------------------- #1151 before
{
  const m = await mark();
  await db.exec(`INSERT INTO public.bounty_moderation (bounty_id, state) VALUES ('${OPEN1}', 'flagged')`);
  await db.exec(`UPDATE public.profiles SET account_status = 'suspended' WHERE id = '${POSTER}'`);
  check('before: a hold and a suspension tell no open board (the defect)', (await sentSince(m)).length === 0);
  await reset();
}

// ---------------------------------------------------------------- #1151 after
await db.exec(VIS_UP);
{
  let m = await mark();
  await db.exec(`INSERT INTO public.bounty_moderation (bounty_id, state) VALUES ('${OPEN1}', 'flagged')`);
  let s = await sentSince(m);
  check('flagging an open listing sends its id once', s.length === 1 && JSON.stringify(ids(s)) === JSON.stringify([OPEN1]), JSON.stringify(s));
  check('on the public topic bounty-visibility, event visibility_changed',
    s[0]?.topic === 'bounty-visibility' && s[0]?.event === 'visibility_changed' && s[0]?.private === false, JSON.stringify(s[0]));
  check('the payload carries ids only', JSON.stringify(Object.keys(s[0]?.payload ?? {})) === '["ids"]', JSON.stringify(s[0]?.payload));

  m = await mark();
  await db.exec(`UPDATE public.bounty_moderation SET state = 'under_review' WHERE bounty_id = '${OPEN1}'`);
  await db.exec(`UPDATE public.bounty_moderation SET notes = 'looked at it' WHERE bounty_id = '${OPEN1}'`);
  check('held to held, and edits that leave the state alone, send nothing', (await sentSince(m)).length === 0);

  m = await mark();
  await db.exec(`UPDATE public.bounty_moderation SET state = 'approved' WHERE bounty_id = '${OPEN1}'`);
  s = await sentSince(m);
  check('releasing it sends its id again', s.length === 1 && ids(s)[0] === OPEN1, JSON.stringify(s));

  m = await mark();
  await db.exec(`UPDATE public.bounty_moderation SET state = 'active' WHERE bounty_id = '${OPEN1}'`);
  await db.exec(`INSERT INTO public.bounty_moderation (bounty_id, state) VALUES ('${OPEN2}', 'active')`);
  check('visible to visible, and a first row that is not held, send nothing', (await sentSince(m)).length === 0);

  m = await mark();
  await db.exec(`INSERT INTO public.bounty_moderation (bounty_id, state) VALUES ('${DONE}', 'removed')`);
  check('a listing that is not open sends nothing', (await sentSince(m)).length === 0);
  await reset();

  m = await mark();
  await db.exec(`UPDATE public.profiles SET account_status = 'suspended' WHERE id = '${POSTER}'`);
  s = await sentSince(m);
  check('suspending a poster sends their open listings (poster_id or user_id), not closed ones or others',
    s.length === 1 && JSON.stringify(ids(s)) === JSON.stringify([OPEN1, OPEN2].sort()), JSON.stringify(s));

  m = await mark();
  await db.exec(`UPDATE public.profiles SET account_status = 'banned' WHERE id = '${POSTER}'`);
  await db.exec(`UPDATE public.profiles SET username = 'renamed' WHERE id = '${POSTER}'`);
  check('suspended to banned, and other profile edits, send nothing', (await sentSince(m)).length === 0);

  m = await mark();
  await db.exec(`UPDATE public.profiles SET account_status = 'active' WHERE id = '${POSTER}'`);
  s = await sentSince(m);
  check('reinstating the poster sends their open listings again', s.length === 1 && ids(s).length === 2, JSON.stringify(s));

  m = await mark();
  await db.exec(`UPDATE public.profiles SET account_status = 'suspended' WHERE id = '${OTHER}'`);
  await db.exec(`UPDATE public.profiles SET account_status = 'suspended' WHERE id = '${OTHER}'`);
  s = await sentSince(m);
  check('a repeated suspension sends once', s.length === 1 && ids(s)[0] === ELSE, JSON.stringify(s));
  await reset();

  // realtime.send failing must not fail the write.
  await db.exec(`CREATE OR REPLACE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true)
    RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'realtime down'; END $$;`);
  let wrote = true;
  try {
    await db.exec(`INSERT INTO public.bounty_moderation (bounty_id, state) VALUES ('${OPEN1}', 'flagged')`);
    await db.exec(`UPDATE public.profiles SET account_status = 'banned' WHERE id = '${POSTER}'`);
  } catch (e) {
    wrote = false;
    console.log('      ', e.message);
  }
  const held = await rows(`SELECT state FROM public.bounty_moderation WHERE bounty_id = '${OPEN1}'`);
  const status = await rows(`SELECT account_status FROM public.profiles WHERE id = '${POSTER}'`);
  check('a broken realtime.send never blocks the hold or the suspension',
    wrote && held[0]?.state === 'flagged' && status[0]?.account_status === 'banned');
  await db.exec(`CREATE OR REPLACE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true)
    RETURNS void LANGUAGE sql AS $$ INSERT INTO realtime.sent (payload, event, topic, private) VALUES ($1, $2, $3, $4) $$;`);
  await reset();

  const grants = await rows(`
    SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname IN ('fn_broadcast_bounty_visibility', 'fn_moderation_state_is_held',
       'trg_bounty_moderation_broadcast_visibility', 'trg_profiles_broadcast_listing_visibility')`);
  check('clients can call none of the four new functions',
    grants.length === 4 && grants.every(g => !g.anon && !g.auth), JSON.stringify(grants));
}

// ---------------------------------------------------------------- #1151 rollback
await db.exec(VIS_DOWN);
{
  const m = await mark();
  await db.exec(`INSERT INTO public.bounty_moderation (bounty_id, state) VALUES ('${OPEN1}', 'flagged')`);
  await db.exec(`UPDATE public.profiles SET account_status = 'suspended' WHERE id = '${POSTER}'`);
  const left = await rows(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE '%visibility%'`);
  check('rollback: no sends and no functions left', (await sentSince(m)).length === 0 && left[0].n === 0);
  await reset();
}

// ---------------------------------------------------------------- #1230
const seedRuns = async () => {
  await db.exec(`DELETE FROM public.moderation_sweep_runs; DELETE FROM public.job_health; DELETE FROM public.ops_http_requests;
    INSERT INTO public.moderation_sweep_runs (run_at) VALUES (now() - interval '200 days'), (now() - interval '91 days'),
      (now() - interval '89 days'), (now());
    INSERT INTO public.job_health (job_name, beat_at) VALUES ('x', now() - interval '31 days'), ('x', now());
    INSERT INTO public.ops_http_requests (created_at) VALUES (now() - interval '3 days'), (now());`);
};
const counts = async () => (await rows(`SELECT
  (SELECT count(*)::int FROM public.moderation_sweep_runs) AS runs,
  (SELECT count(*)::int FROM public.job_health) AS beats,
  (SELECT count(*)::int FROM public.ops_http_requests) AS http`))[0];
const hasIndex = async () => (await rows(`SELECT count(*)::int AS n FROM pg_indexes
  WHERE tablename = 'moderation_sweep_runs' AND indexname = 'moderation_sweep_runs_run_at_idx'`))[0].n === 1;

await seedRuns();
await db.exec('SELECT public.fn_prune_job_health()');
{
  const c = await counts();
  check('before #1230: sweep runs are never pruned and have no run_at index (the defect)', c.runs === 4 && !(await hasIndex()), JSON.stringify(c));
}

await db.exec(RET_UP);
await seedRuns();
await db.exec('SELECT public.fn_prune_job_health()');
{
  const c = await counts();
  check('after #1230: runs older than 90 days are pruned, newer ones kept', c.runs === 2, JSON.stringify(c));
  check('after #1230: the earlier prune rules still apply', c.beats === 1 && c.http === 1, JSON.stringify(c));
  check('after #1230: the run_at index exists', await hasIndex());
  // Four rows always seq-scan; with that ruled out, the planner must find the index.
  await db.exec('SET enable_seqscan = off');
  const plan = (await rows(`EXPLAIN SELECT max(run_at) FROM public.moderation_sweep_runs WHERE succeeded`)).map(r => r['QUERY PLAN']).join(' ');
  await db.exec('RESET enable_seqscan');
  check('after #1230: the probe can use the index', /moderation_sweep_runs_run_at_idx/.test(plan), plan);
  const d = await rows(`SELECT description FROM public.job_health_expectations WHERE job_name = 'job-health-retention-daily'`);
  check('after #1230: the retention job description names sweep runs', /moderation_sweep_runs \(90d\)/.test(d[0].description));
  const g = await rows(`SELECT has_function_privilege('anon', 'public.fn_prune_job_health()', 'EXECUTE') AS a,
    has_function_privilege('authenticated', 'public.fn_prune_job_health()', 'EXECUTE') AS b`);
  check('after #1230: clients still cannot call the prune', !g[0].a && !g[0].b, JSON.stringify(g));
}

await db.exec(RET_DOWN);
await seedRuns();
await db.exec('SELECT public.fn_prune_job_health()');
{
  const c = await counts();
  check('rollback #1230: prune is back to the old rules and the index is gone', c.runs === 4 && c.beats === 1 && !(await hasIndex()), JSON.stringify(c));
}

console.log(`\n${passes} passed, ${failures} failed`);
await db.close();
process.exit(failures ? 1 : 0);
