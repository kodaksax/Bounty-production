/* scripts/verify-profile-bio-contact-pglite.mjs
 *
 * Runs 20270101120000_profile_bio_contact_info.sql (and its rollback) on
 * in-process PostgreSQL (PGlite), with the real chat detectors from git.
 *
 *   node scripts/verify-profile-bio-contact-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const NAME = '20270101120000_profile_bio_contact_info';
const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/${NAME}.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${NAME}.down.sql`, 'utf8');
const CASES = JSON.parse(fs.readFileSync(`${REPO}/__tests__/fixtures/application-contact-cases.json`, 'utf8')).cases;
function extract(file, fn) {
  const src = fs.readFileSync(`${REPO}/supabase/migrations/${file}`, 'utf8');
  const m = src.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\([\\s\\S]*?\\n\\$\\$;`));
  if (!m) throw new Error(`${fn} not found in ${file}`);
  return m[0];
}

const db = await PGlite.create();
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const U = '00000000-0000-0000-0000-0000000000a1'; // onboarded
const N = '00000000-0000-0000-0000-0000000000b1'; // still signing up
const X = '00000000-0000-0000-0000-0000000000c1'; // created below

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, username text, display_name text, about text, onboarding_completed boolean DEFAULT false);
GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated;
INSERT INTO public.profiles (id, username, about, onboarding_completed) VALUES
  ('${U}', 'u', 'old bio, call 415-555-0123', true), ('${N}', 'n', NULL, false);
`);
await db.exec(extract('20261228120000_contact_scan_glued_number_words.sql', 'fn_application_contact_info_kinds'));
await db.exec(extract('20261218130000_chat_contact_block_before_escrow.sql', 'fn_chat_contact_info_kinds'));
await db.exec(extract('20261219120000_chat_media_links_before_escrow.sql', 'fn_chat_link_present'));
await db.exec(`REVOKE ALL ON FUNCTION public.fn_application_contact_info_kinds(text), public.fn_chat_contact_info_kinds(text),
  public.fn_chat_link_present(text) FROM PUBLIC, anon, authenticated`);
await db.exec(MIGRATION);
// Write as the app does, so a missing internal grant would show up here.
await db.exec('SET ROLE authenticated');

async function run(sql, params = []) {
  try { await db.query(sql, params); return 'ok'; }
  catch (e) { return { code: e.code, message: e.message, detail: e.detail }; }
}
const setBio = (bio, id = U) => run('UPDATE public.profiles SET about = $1 WHERE id = $2', [bio, id]);
const row = async (id) => (await db.query('SELECT * FROM public.profiles WHERE id = $1', [id])).rows[0];
const refused = (r, detail) => typeof r === 'object' && r.code === '23514' && r.message === 'profile_bio_contact_info'
  && (detail === undefined || r.detail === detail);

console.log('Existing bios');
check('other fields save next to an old bio', await run(
  `UPDATE public.profiles SET display_name = 'Sam', about = about WHERE id = '${U}'`) === 'ok');
check('the old bio is untouched', (await row(U)).about === 'old bio, call 415-555-0123');

console.log('Editing a bio');
check('phone, email and link refused, kinds in order',
  refused(await setBio('415-555-0123, sam@gmail.com, https://example.com'), 'phone,email,link'));
check('ordinary bio saves', await setBio('10 years of moving and yard work') === 'ok');
check('empty bio saves', await setBio('') === 'ok');
check('null bio saves', await setBio(null) === 'ok');
check('Bounty support email and site save', await setBio('support@bountyfinder.app https://bountyfinder.net/b/1') === 'ok');

console.log('Shared cases (the same ones the app runs)');
for (const c of CASES) {
  await setBio(null);
  const r = await setBio(c.text);
  check(JSON.stringify(c.text), c.kinds.length ? refused(r, c.kinds.join(',')) : r === 'ok', r);
}

console.log('Sign-up never fails over a bio');
check('the write that finishes onboarding succeeds', await run(
  `UPDATE public.profiles SET about = 'text 415-555-0123', display_name = 'New', onboarding_completed = true WHERE id = '${N}'`) === 'ok');
const n = await row(N);
check('everything but the bio is saved', n.onboarding_completed === true && n.display_name === 'New' && n.about === null, n);
check('afterwards the bio is refused', refused(await run(
  `UPDATE public.profiles SET about = 'text 415-555-0123', onboarding_completed = true WHERE id = '${N}'`), 'phone'));
check('a new profile is created', await run(
  `INSERT INTO public.profiles (id, username, about) VALUES ('${X}', 'x', 'sam@gmail.com')`) === 'ok');
check('without the bio', (await row(X)).about === '');

console.log('Escape, grants, rollback');
await db.exec('RESET ROLE');
await db.exec(`BEGIN; SET LOCAL bounty.allow_bio_contact = 'on'; UPDATE public.profiles SET about = 'sam@gmail.com' WHERE id = '${X}'; COMMIT;`);
check('maintenance escape works', (await row(X)).about === 'sam@gmail.com');
const g = (await db.query(`SELECT has_function_privilege('authenticated', 'public.fn_profiles_bio_contact_info()', 'EXECUTE') a,
  has_function_privilege('anon', 'public.fn_profiles_bio_contact_info()', 'EXECUTE') b`)).rows[0];
check('trigger function not executable by clients', !g.a && !g.b, g);
await db.exec(MIGRATION);
check('migration applies twice', refused(await setBio('call 415-555-0123')));
await db.exec(ROLLBACK);
check('after rollback bios are not checked', await setBio('call 415-555-0123') === 'ok');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
