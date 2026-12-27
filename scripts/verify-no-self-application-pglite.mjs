/* scripts/verify-no-self-application-pglite.mjs
 *
 * Functional check for 20261227200000_no_self_application.sql on an in-process
 * PostgreSQL (PGlite): the poster can't apply to their own bounty, anyone else
 * can, a request whose hunter was deleted (both sides may be null) is left
 * alone, and an old self-application doesn't block the migration. Then the
 * rollback.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-no-self-application-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, 'supabase', p), 'utf8');
const NAME = '20261227200000_no_self_application';
const P = "'00000000-0000-4000-8000-0000000000a1'";
const H = "'00000000-0000-4000-8000-0000000000b1'";

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const db = await PGlite.create();
await db.exec(`
CREATE TABLE public.bounty_requests (
  id serial PRIMARY KEY, poster_id uuid, hunter_id uuid, status text NOT NULL DEFAULT 'pending');
CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY);
`);
const apply = (hunter) =>
  db.query(`INSERT INTO public.bounty_requests (poster_id, hunter_id) VALUES (${P}, ${hunter})`).then(() => 'ok', (e) => e.code);

check('before: a poster can apply to their own bounty', (await apply(P)) === 'ok');
await db.exec(read(`migrations/${NAME}.sql`));
await db.exec(read(`migrations/${NAME}.sql`));
check('after (run twice, over an old self-application): refused', (await apply(P)) === '23514');
check('someone else can still apply', (await apply(H)) === 'ok');
const moved = await db.query(`UPDATE public.bounty_requests SET hunter_id = poster_id WHERE hunter_id = ${H}`).then(() => 'ok', (e) => e.code);
check('an application cannot be changed into one', moved === '23514', moved);
const cleared = await db.query(`UPDATE public.bounty_requests SET hunter_id = NULL, poster_id = NULL WHERE hunter_id = ${H}`).then(() => 'ok', (e) => e.code);
check('account deletion can still clear both sides', cleared === 'ok', cleared);
await db.exec(read(`rollbacks/staging/${NAME}.down.sql`));
check('rollback removes the rule', (await apply(P)) === 'ok');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
