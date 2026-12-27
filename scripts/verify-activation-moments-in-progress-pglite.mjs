/* scripts/verify-activation-moments-in-progress-pglite.mjs
 *
 * Functional check for 20261227190000_activation_moments_in_progress.sql on an
 * in-process PostgreSQL (PGlite): with production's older status check a prompt
 * can't be marked started; after the migration it can, unknown statuses are
 * still refused, and it runs twice. Then the rollback.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-activation-moments-in-progress-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, 'supabase', p), 'utf8');
const NAME = '20261227190000_activation_moments_in_progress';

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const db = await PGlite.create();
// Production's table as it is: the check has no 'in_progress'.
await db.exec(`
CREATE TABLE public.user_activation_moments (
  id int PRIMARY KEY,
  status text NOT NULL DEFAULT 'pending' CONSTRAINT user_activation_moments_status_check
    CHECK (status IN ('pending','shown','dismissed','completed','expired','snoozed'))
);
CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY);
INSERT INTO public.user_activation_moments VALUES (1, 'shown');
`);
const setStatus = (s) =>
  db.query('UPDATE public.user_activation_moments SET status = $1 WHERE id = 1', [s]).then(() => 'ok', (e) => e.code);

check('before: started is refused', (await setStatus('in_progress')) === '23514');
await db.exec(read(`migrations/${NAME}.sql`));
await db.exec(read(`migrations/${NAME}.sql`));
check('after (run twice): started is saved', (await setStatus('in_progress')) === 'ok');
check('an unknown status is still refused', (await setStatus('nonsense')) === '23514');
await db.exec(read(`rollbacks/staging/${NAME}.down.sql`));
const kept = (await db.query('SELECT status FROM public.user_activation_moments')).rows[0].status;
check('rollback keeps the started row', kept === 'in_progress', kept);
check('rollback refuses new ones again', (await setStatus('in_progress')) === '23514');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
