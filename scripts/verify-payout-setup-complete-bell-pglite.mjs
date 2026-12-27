/* scripts/verify-payout-setup-complete-bell-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261227130000_payout_setup_complete_bell.sql (#1238) on
 * an in-process PostgreSQL (PGlite): the bell accepts the notice, every type
 * allowed before still is, unknown types are still refused, re-apply, rollback,
 * and the fail-closed guard.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-payout-setup-complete-bell-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const UP = read('supabase/migrations/20261227130000_payout_setup_complete_bell.sql');
const DOWN = read('supabase/rollbacks/production/20261227130000_payout_setup_complete_bell.down.sql');
// The check as it stands before this migration.
const PREVIOUS = read('supabase/migrations/20261223210000_rehire_invite.sql').match(
  /ALTER TABLE public\.notifications ADD CONSTRAINT notifications_type_check[\s\S]*?;/
)[0];
const previousTypes = [...PREVIOUS.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}
const accepts = async (type) => {
  try { await q('INSERT INTO public.notifications (type) VALUES ($1)', [type]); return true; } catch { return false; }
};
const def = async () =>
  (await q(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'notifications_type_check'`)).rows[0].d;

await db.exec(`CREATE TABLE public.notifications (id serial PRIMARY KEY, type text); ${PREVIOUS}`);
check('before: the bell refuses payout_setup_complete', (await accepts('payout_setup_complete')) === false);
for (const t of previousTypes) await accepts(t);

await db.exec(UP);
check('after: the bell accepts it', await accepts('payout_setup_complete'));
const refused = [];
for (const t of previousTypes) if (!(await accepts(t))) refused.push(t);
check(`all ${previousTypes.length} earlier types are still accepted`, previousTypes.length > 50 && refused.length === 0, refused);
check('unknown types are still refused', (await accepts('nonsense')) === false);

await db.exec(UP);
check('re-applying does not add the type twice', ((await def()).match(/payout_setup_complete/g) || []).length === 1);

await db.exec(DOWN);
check('rollback leaves existing bell rows valid', await accepts('payout_setup_complete'));

await db.exec(`DELETE FROM public.notifications; ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
  ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['message'::text, 'local_only_type'::text]));`);
let guarded = '';
try { await db.exec(UP); } catch (e) { guarded = e.message; await db.exec('ROLLBACK'); }
check('refuses to run when it would drop a type this database allows, and names it', /would drop: local_only_type/.test(guarded), guarded);
const kept = await def();
check("...and leaves that database's check as it was", /local_only_type/.test(kept) && !/payout_setup_complete/.test(kept), kept);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
