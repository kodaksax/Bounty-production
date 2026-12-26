/* scripts/verify-acquisition-question-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261218120000_acquisition_self_reports.sql and
 * 20261226120000_acquisition_dont_remember.sql on an
 * in-process PostgreSQL (PGlite): one row per user, written only by that user,
 * and the first answer can't be changed or removed from the app.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-acquisition-question-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, 'supabase', p), 'utf8').replace(/\r\n/g, '\n');

const NAME = '20261218120000_acquisition_self_reports';
const WIDEN = '20261226120000_acquisition_dont_remember';
const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b1';

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const db = await PGlite.create();
// Supabase's default privileges hand every new table to anon and
// authenticated, which is what the migration's revoke has to undo.
await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY);
INSERT INTO auth.users VALUES ('${A}'), ('${B}');
`);
await db.exec(read(`migrations/${NAME}.sql`));
await db.exec(read(`migrations/${WIDEN}.sql`));

/** Runs one statement as a client role; returns { rows, count } or { code }. */
async function as(role, uid, sql) {
  await db.exec(`SET ROLE ${role}; SELECT set_config('request.jwt.claims', '${uid ? JSON.stringify({ sub: uid, role }) : ''}', false);`);
  try {
    const result = await db.query(sql);
    return { rows: result.rows, count: result.affectedRows };
  } catch (e) {
    return { code: e.code };
  } finally {
    await db.exec('RESET ROLE');
  }
}
const insert = (user, source = 'reddit', surface = 'onboarding') =>
  `INSERT INTO public.acquisition_self_reports (user_id, source, surface) VALUES ('${user}', '${source}', '${surface}')`;
const all = async () => (await db.query('SELECT user_id, source, surface FROM public.acquisition_self_reports ORDER BY user_id')).rows;

let r = await as('authenticated', A, insert(A));
check('a user saves their own answer', !r.code, r);
r = await as('authenticated', A, insert(A, 'friend', 'first_post'));
check('a second answer is refused with 23505, which the app treats as saved', r.code === '23505', r);
check('the first answer stands, in one row', JSON.stringify(await all()) === JSON.stringify([{ user_id: A, source: 'reddit', surface: 'onboarding' }]), await all());

r = await as('authenticated', A, insert(B));
check("nobody can answer for someone else", r.code === '42501', r);
r = await as('authenticated', A, `UPDATE public.acquisition_self_reports SET source = 'friend'`);
check('an answer cannot be changed', r.code === '42501', r);
r = await as('authenticated', A, 'DELETE FROM public.acquisition_self_reports');
check('an answer cannot be deleted', r.code === '42501', r);
r = await as('authenticated', A, 'TRUNCATE public.acquisition_self_reports');
check('the table cannot be truncated', r.code === '42501', r);

r = await as('authenticated', A, 'SELECT source FROM public.acquisition_self_reports');
check('a user reads their own answer', r.rows?.length === 1, r);
r = await as('authenticated', B, 'SELECT source FROM public.acquisition_self_reports');
check("a user does not see anyone else's", r.rows?.length === 0, r);
r = await as('anon', null, 'SELECT source FROM public.acquisition_self_reports');
check('signed-out visitors cannot read', r.code === '42501', r);
r = await as('anon', null, insert(B));
check('signed-out visitors cannot write', r.code === '42501', r);

r = await as('authenticated', B, insert(B, 'billboard'));
check('an unknown source is refused', r.code === '23514', r);
r = await as('authenticated', B, insert(B, 'reddit', 'settings'));
check('an unknown surface is refused', r.code === '23514', r);

// Every value the app can send, read from the app's own option list.
const options = fs.readFileSync(path.join(REPO, 'lib/onboarding/acquisition-question.ts'), 'utf8');
const values = [...options.matchAll(/\{ label: (?:'[^']+'|"[^"]+"), value: '([^']+)' \}/g)].map((m) => m[1]);
check('the app offers 13 options', values.length === 13, values);
for (const value of values) {
  r = await as('authenticated', B, insert(B, value, 'first_post'));
  check(`accepts ${value}`, !r.code, r);
  await db.query('DELETE FROM public.acquisition_self_reports WHERE user_id = $1', [B]);
}

await db.query('DELETE FROM auth.users WHERE id = $1', [A]);
check('deleting the account deletes its answer', (await all()).length === 0, await all());

for (const env of ['staging', 'production']) {
  await db.exec(insert(B, 'dont_remember'));
  await db.exec(read(`rollbacks/${env}/${WIDEN}.down.sql`));
  check(`${env} rollback keeps saved Don't remember answers`, (await all()).length === 1, await all());
  await db.query('DELETE FROM public.acquisition_self_reports');
  r = await as('authenticated', B, insert(B, 'dont_remember'));
  check(`${env} rollback refuses new ones`, r.code === '23514', r);
  await db.exec(read(`rollbacks/${env}/${NAME}.down.sql`));
  const gone = (await db.query(`SELECT to_regclass('public.acquisition_self_reports') AS t`)).rows[0].t === null;
  check(`${env} rollback removes the table`, gone);
  await db.exec(read(`migrations/${NAME}.sql`));
  await db.exec(read(`migrations/${WIDEN}.sql`));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
