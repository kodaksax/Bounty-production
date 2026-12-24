/* scripts/verify-apply-staging-migrations-pglite.mjs
 *
 * Runs scripts/apply-staging-migrations.js's plan against an in-process
 * PostgreSQL (PGlite): each file and its ledger row commit together or not at
 * all, a failure stops the run, and a second run has nothing to do. It also
 * plans the repo's real migrations, so a file the tool can't apply is known
 * before anyone needs it on staging.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-apply-staging-migrations-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const { planMigrations, applyPlan } = createRequire(import.meta.url)('./apply-staging-migrations.js');

let passed = 0;
let failed = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  ok ? passed++ : failed++;
};

const db = new PGlite();
await db.exec('CREATE SCHEMA supabase_migrations; CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);');
// node-postgres runs a multi-statement string when no values are given; PGlite needs exec for that.
const client = { query: (sql, values) => (values ? db.query(sql, values) : db.exec(sql)) };
const ledger = async () => (await db.query('SELECT version, name FROM supabase_migrations.schema_migrations ORDER BY version')).rows;
const exists = async (t) => (await db.query('SELECT to_regclass($1) IS NOT NULL AS ok', [t])).rows[0].ok;

const SQL = {
  '20270101000000_wrapped.sql': '-- a comment\nBEGIN;\n\nCREATE TABLE public.a (id int);\nINSERT INTO public.a VALUES (1);\n\nCOMMIT;\n',
  '20270102000000_bare.sql': 'CREATE TABLE public.b (id int);\nDO $$\nBEGIN\n  INSERT INTO public.b VALUES (1);\nEND $$;\n',
  '20270103000000_broken.sql': 'BEGIN;\nCREATE TABLE public.c (id int);\nSELECT 1/0;\nCOMMIT;\n',
  '20270104000000_after.sql': 'CREATE TABLE public.d (id int);\n',
};
const plan = async () => planMigrations(Object.keys(SQL), await ledger(), (f) => SQL[f], '20261231000000');

let error = '';
await applyPlan(client, await plan(), () => {}).catch((e) => (error = e.message));
check('a wrapped and an unwrapped file both apply', (await exists('public.a')) && (await exists('public.b')));
check('each is recorded under its own version and name', JSON.stringify((await ledger()).map((r) => `${r.version}_${r.name}`)) === '["20270101000000_wrapped","20270102000000_bare"]');
check('the failing file is named', error.includes('20270103000000_broken.sql failed and was rolled back'));
check('a failing file leaves nothing behind', !(await exists('public.c')));
check('nothing after the failure runs', !(await exists('public.d')));

SQL['20270103000000_broken.sql'] = SQL['20270103000000_broken.sql'].replace('SELECT 1/0;\n', '');
await applyPlan(client, await plan(), () => {});
check('a second run applies only what is left', (await ledger()).length === 4 && (await exists('public.d')));
check('then there is nothing to do', (await plan()).length === 0);
check('no file ran twice', (await db.query('SELECT count(*)::int AS n FROM public.a')).rows[0].n === 1);

const DIR = path.join(REPO, 'supabase', 'migrations');
let planned = 0;
error = '';
try {
  planned = planMigrations(fs.readdirSync(DIR), [], (f) => fs.readFileSync(path.join(DIR, f), 'utf8')).length;
} catch (e) {
  error = e.message;
}
check(`every migration after the baseline can be applied this way (${planned})${error && `: ${error}`}`, planned > 0 && !error);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
