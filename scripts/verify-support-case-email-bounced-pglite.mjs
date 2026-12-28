/* scripts/verify-support-case-email-bounced-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261228120000_support_case_email_bounced.sql (#1272) on
 * an in-process PostgreSQL (PGlite): the new kind is accepted, every kind
 * allowed before still is, unknown kinds are still refused, re-apply, rollback,
 * and the fail-closed guard.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-support-case-email-bounced-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const UP = read('supabase/migrations/20261228120000_support_case_email_bounced.sql');
const DOWN = read('supabase/rollbacks/production/20261228120000_support_case_email_bounced.down.sql');
// The check as it stands before this migration.
const PREVIOUS = read('supabase/migrations/20261203120000_wallet_two_balances.sql').match(
  /ALTER TABLE public\.support_cases ADD CONSTRAINT support_cases_kind_check[\s\S]*?;/
)[0];
const previousKinds = [...PREVIOUS.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}
const accepts = async (kind) => {
  try { await q('INSERT INTO public.support_cases (kind) VALUES ($1)', [kind]); return true; } catch { return false; }
};
const def = async () =>
  (await q(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'support_cases_kind_check'`)).rows[0].d;

await db.exec(`CREATE TABLE public.support_cases (id serial PRIMARY KEY, kind text NOT NULL); ${PREVIOUS}`);
check('before: email_bounced is refused', (await accepts('email_bounced')) === false);
for (const k of previousKinds) await accepts(k);

await db.exec(UP);
check('after: email_bounced is accepted', await accepts('email_bounced'));
const refused = [];
for (const k of previousKinds) if (!(await accepts(k))) refused.push(k);
check(`all ${previousKinds.length} earlier kinds are still accepted`, previousKinds.length === 8 && refused.length === 0, refused);
check('unknown kinds are still refused', (await accepts('nonsense')) === false);

await db.exec(UP);
check('re-applying does not add the kind twice', ((await def()).match(/email_bounced/g) || []).length === 1);

await db.exec(DOWN);
check('rollback leaves existing cases valid', await accepts('email_bounced'));

await db.exec(`DELETE FROM public.support_cases; ALTER TABLE public.support_cases DROP CONSTRAINT support_cases_kind_check;
  ALTER TABLE public.support_cases ADD CONSTRAINT support_cases_kind_check CHECK (kind = ANY (ARRAY['web_contact'::text, 'local_only_kind'::text]));`);
let guarded = '';
try { await db.exec(UP); } catch (e) { guarded = e.message; await db.exec('ROLLBACK'); }
check('refuses to run when it would drop a kind this database allows, and names it', /would drop: local_only_kind/.test(guarded), guarded);
const kept = await def();
check("...and leaves that database's check as it was", /local_only_kind/.test(kept) && !/email_bounced/.test(kept), kept);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
