/* scripts/verify-hide-suspended-posters-pglite.mjs
 *
 * Functional checks for
 *   supabase/migrations/20261220230100_hide_suspended_posters_listings.sql
 * on an in-process PostgreSQL (PGlite).
 *
 * The schema is a minimal stand-in with production's columns for the rows
 * involved. auth.uid() reads request.jwt.claims like Supabase's, and the
 * RESTRICTIVE policy bounties_select_moderation_hold is recreated as in
 * production so the checks run through RLS as real roles.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite @electric-sql/pglite-postgis   (or set PGLITE_DIR)
 *   node scripts/verify-hide-suspended-posters-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const { postgis } = await import(pathToFileURL(req.resolve('@electric-sql/pglite-postgis')).href);

const UP = fs.readFileSync(`${REPO}/supabase/migrations/20261220230100_hide_suspended_posters_listings.sql`, 'utf8');
const DOWN = fs.readFileSync(`${REPO}/supabase/rollbacks/production/20261220230100_hide_suspended_posters_listings.down.sql`, 'utf8');

const db = await PGlite.create({ extensions: { postgis } });
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}
async function as(role, sub, fn) {
  const claims = JSON.stringify(sub ? { role, sub, app_metadata: role === 'admin' ? { role: 'admin' } : {} } : { role });
  const pgRole = role === 'admin' ? 'authenticated' : role;
  await db.exec(`SELECT set_config('request.jwt.claims', '${claims}', false); SET ROLE ${pgRole};`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`); }
}

const ID = {
  active: '00000000-0000-4000-8000-000000000001',
  suspended: '00000000-0000-4000-8000-000000000002',
  banned: '00000000-0000-4000-8000-000000000003',
  hunter: '00000000-0000-4000-8000-000000000004',
  applicant: '00000000-0000-4000-8000-000000000005',
  admin: '00000000-0000-4000-8000-000000000006',
  hired: '00000000-0000-4000-8000-000000000007',
  bClean: '10000000-0000-4000-8000-000000000001',
  bSuspended: '10000000-0000-4000-8000-000000000002',
  bBanned: '10000000-0000-4000-8000-000000000003',
  bFlagged: '10000000-0000-4000-8000-000000000004',
  bApproved: '10000000-0000-4000-8000-000000000005',
  bSuspendedLegacy: '10000000-0000-4000-8000-000000000006',
};

await db.exec(`
  CREATE SCHEMA extensions;
  CREATE EXTENSION postgis SCHEMA extensions;
  SET search_path TO public, extensions;
  CREATE ROLE anon; CREATE ROLE authenticated;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
    $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT nullif(auth.jwt() ->> 'sub', '')::uuid $$;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated;

  CREATE TYPE bounty_status_enum AS ENUM ('open','in_progress','completed','archived','cancelled','deleted');
  CREATE TYPE work_type_enum AS ENUM ('online','in_person');
  CREATE TABLE public.profiles (id uuid PRIMARY KEY, account_status text NOT NULL DEFAULT 'active', is_internal boolean DEFAULT false);
  CREATE TABLE public.bounties (
    id uuid PRIMARY KEY, title text, description text, amount numeric, category text,
    work_type work_type_enum, neighborhood text, zip_code text, created_at timestamptz DEFAULT now(),
    status bounty_status_enum, completed_at timestamptz, is_stale boolean,
    poster_id uuid, user_id uuid, accepted_by uuid,
    is_test boolean NOT NULL DEFAULT false, is_for_honor boolean DEFAULT false, username text, avatar text,
    deadline timestamptz, approx_latitude double precision, approx_longitude double precision,
    geom extensions.geography(Point, 4326));
  CREATE TABLE public.bounty_moderation (bounty_id uuid PRIMARY KEY, state text);
  CREATE TABLE public.bounty_requests (id serial PRIMARY KEY, bounty_id uuid, hunter_id uuid);
  CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS
    $$ SELECT coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin' $$;
  GRANT SELECT ON public.bounties TO anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
`);
// Production's definitions before this change (the rollback file holds them verbatim).
await db.exec(DOWN);
await db.exec(`
  GRANT ALL ON public.public_bounties TO anon, authenticated; -- what default grants would give a new view
  ALTER TABLE public.bounties ENABLE ROW LEVEL SECURITY;
  CREATE POLICY bounties_select_authenticated ON public.bounties FOR SELECT TO authenticated USING (true);
  CREATE POLICY bounties_select_anon ON public.bounties FOR SELECT TO anon USING (true);
  CREATE POLICY bounties_select_moderation_hold ON public.bounties AS RESTRICTIVE FOR SELECT TO anon, authenticated
    USING (public.fn_bounty_moderation_visible(id, poster_id, user_id, accepted_by));
`);

await q(`INSERT INTO profiles (id, account_status) VALUES
  ($1,'active'),($2,'suspended'),($3,'banned'),($4,'active'),($5,'active'),($6,'active'),($7,'active')`,
  [ID.active, ID.suspended, ID.banned, ID.hunter, ID.applicant, ID.admin, ID.hired]);
const ins = `INSERT INTO bounties (id, title, description, amount, work_type, status, poster_id, user_id, accepted_by)
             VALUES ($1, $2, 'desc', 60, 'in_person', 'open', $3, $4, $5)`;
await q(ins, [ID.bClean, 'Walk my dog', ID.active, null, null]);
await q(ins, [ID.bSuspended, 'Baby sitter needed', ID.suspended, null, ID.hired]);
await q(ins, [ID.bBanned, 'Mow the lawn', ID.banned, null, null]);
await q(ins, [ID.bFlagged, 'Remote work opportunity', ID.active, null, null]);
await q(ins, [ID.bApproved, 'Paint a fence', ID.active, null, null]);
await q(ins, [ID.bSuspendedLegacy, 'Legacy listing', null, ID.suspended, null]);
// Every listing is in the same spot, so distance never explains a missing row.
await q(`UPDATE bounties SET geom = ST_SetSRID(ST_MakePoint(-118.24, 34.05), 4326)::geography`);
await q(`INSERT INTO bounty_moderation VALUES ($1,'flagged'),($2,'approved')`, [ID.bFlagged, ID.bApproved]);
await q(`INSERT INTO bounty_requests (bounty_id, hunter_id) VALUES ($1,$2)`, [ID.bSuspended, ID.applicant]);

const visible = async (role, sub) => (await as(role, sub, () => q(`SELECT id FROM bounties ORDER BY id`))).rows.map(r => r.id);
const publicIds = async () => (await as('anon', null, () => q(`SELECT id FROM public_bounties ORDER BY id`))).rows.map(r => r.id);
const nearby = async (role, sub, radius = 25) => (await as(role, sub, () =>
  q(`SELECT id FROM search_bounties_nearby(34.05, -118.24, $1, NULL, 50, 0, false, true) ORDER BY id`, [radius]))).rows.map(r => r.id);
const functionFacts = async () => (await q(`
  SELECT p.prosecdef, p.provolatile, p.proconfig::text AS config, pg_get_function_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS result
    FROM pg_proc p WHERE p.proname = 'search_bounties_nearby'`)).rows;

console.log('\nBefore (production today)');
check('a hunter sees the suspended poster\'s listing', (await visible('authenticated', ID.hunter)).includes(ID.bSuspended));
check('the public view lists the flagged listing', (await publicIds()).includes(ID.bFlagged));
check('nearby search returns held listings, signed out too', (await nearby('anon', null)).length === 6);
const factsBefore = JSON.stringify(await functionFacts());

console.log('\nAfter');
await db.exec(UP);
await db.exec(UP); // idempotent
const hunter = await visible('authenticated', ID.hunter);
check('hunter: clean listing still visible', hunter.includes(ID.bClean));
check('hunter: approved listing still visible', hunter.includes(ID.bApproved));
check('hunter: suspended poster\'s listing hidden', !hunter.includes(ID.bSuspended), hunter);
check('hunter: banned poster\'s listing hidden', !hunter.includes(ID.bBanned), hunter);
check('hunter: legacy listing with only user_id of a suspended poster hidden', !hunter.includes(ID.bSuspendedLegacy), hunter);
check('hunter: flagged listing still hidden', !hunter.includes(ID.bFlagged), hunter);

const anon = await visible('anon', null);
check('signed out: only clean and approved listings', JSON.stringify(anon) === JSON.stringify([ID.bClean, ID.bApproved].sort()), anon);

check('poster still sees their own listing', (await visible('authenticated', ID.suspended)).includes(ID.bSuspended));
check('existing applicant keeps access', (await visible('authenticated', ID.applicant)).includes(ID.bSuspended));
check('hired helper keeps access', (await visible('authenticated', ID.hired)).includes(ID.bSuspended));
check('admin sees everything', (await visible('admin', ID.admin)).length === 6);

const pub = await publicIds();
check('public view: only clean and approved listings', JSON.stringify(pub) === JSON.stringify([ID.bClean, ID.bApproved].sort()), pub);
const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'public_bounties' ORDER BY ordinal_position`)).rows.map(r => r.column_name);
check('public view keeps its columns', JSON.stringify(cols) === JSON.stringify(['id','title','description','amount','category','work_type','generalized_location','created_at','status','completed_at']), cols);

const clean = JSON.stringify([ID.bClean, ID.bApproved].sort());
for (const [who, role, sub] of [['signed out', 'anon', null], ['hunter', 'authenticated', ID.hunter]]) {
  for (const radius of [25, null]) {
    const ids = await nearby(role, sub, radius);
    check(`nearby search, ${who}, ${radius ? radius + ' miles' : 'any distance'}: only clean and approved listings`, JSON.stringify(ids) === clean, ids);
  }
}
check('nearby search: the poster still finds their own held listing', (await nearby('authenticated', ID.suspended)).includes(ID.bSuspended));
check('nearby search: an existing applicant still finds it', (await nearby('authenticated', ID.applicant)).includes(ID.bSuspended));
check('nearby search: an admin finds everything', (await nearby('admin', ID.admin)).length === 6);
check('nearby search keeps its signature, columns and settings', JSON.stringify(await functionFacts()) === factsBefore);

const grants = (await q(`
  SELECT r || ':' || p AS g FROM unnest(ARRAY['anon','authenticated']) r, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p
   WHERE has_table_privilege(r, 'public.public_bounties', p)`)).rows.map(x => x.g);
check('public view: signed-out visitors may read it, and nobody may write through it', JSON.stringify(grants) === '["anon:SELECT"]', grants);

await q(`UPDATE profiles SET account_status = 'active' WHERE id = $1`, [ID.suspended]);
check('lifting the suspension returns it to nearby search', (await nearby('authenticated', ID.hunter)).includes(ID.bSuspended));
check('lifting the suspension shows the listing again', (await visible('authenticated', ID.hunter)).includes(ID.bSuspended));
await q(`UPDATE profiles SET account_status = 'suspended' WHERE id = $1`, [ID.suspended]);

console.log('\nRollback');
await db.exec(DOWN);
check('rollback: suspended poster\'s listing visible again (previous behaviour)', (await visible('authenticated', ID.hunter)).includes(ID.bSuspended));
check('rollback: public view lists the flagged listing again', (await publicIds()).includes(ID.bFlagged));
check('rollback: nearby search returns everything again', (await nearby('anon', null)).length === 6);

console.log(`\n${pass} passed, ${fail} failed`);
await db.close();
process.exit(fail === 0 ? 0 : 1);
