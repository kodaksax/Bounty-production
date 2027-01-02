/* scripts/verify-email-code-gate-pglite.mjs
 *
 * Functional checks for
 *   supabase/migrations/20261231220000_email_code_before_post_or_apply.sql
 * on an in-process PostgreSQL (PGlite): with the switch off nobody is asked;
 * with it on, only new email-and-password accounts are; confirming needs a
 * session from an emailed code; the stamp can't be written by the client; the
 * refusals on posting and offering; grants; rollback.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-email-code-gate-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const UP = read('supabase/migrations/20261231220000_email_code_before_post_or_apply.sql');
const DOWN = read('supabase/rollbacks/production/20261231220000_email_code_before_post_or_apply.down.sql');

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
  CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
    $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, raw_app_meta_data jsonb);
  CREATE TABLE public.profiles (
    id uuid PRIMARY KEY, username text, is_internal boolean, created_at timestamptz DEFAULT now());
  CREATE TABLE public.posting_policy_config (id boolean PRIMARY KEY DEFAULT true);
  INSERT INTO public.posting_policy_config DEFAULT VALUES;
  CREATE TABLE public.bounties (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), poster_id uuid, title text);
  CREATE TABLE public.bounty_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid);
  GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO authenticated;
`);
await db.exec(UP);

const OLD = '10000000-0000-4000-8000-000000000001';    // email account from before the switch
const NEW = '10000000-0000-4000-8000-000000000002';    // email account after the switch
const APPLE = '10000000-0000-4000-8000-000000000003';  // Apple sign-in after the switch
const GOOGLE_LINKED = '10000000-0000-4000-8000-000000000004'; // email first, Google linked
const STAFF = '10000000-0000-4000-8000-000000000005';  // internal
await q(`INSERT INTO auth.users (id, raw_app_meta_data) VALUES
  ($1, '{"provider":"email","providers":["email"]}'), ($2, '{"provider":"email","providers":["email"]}'),
  ($3, '{"provider":"apple","providers":["apple"]}'), ($4, '{"provider":"email","providers":["email","google"]}'),
  ($5, '{"provider":"email","providers":["email"]}')`, [OLD, NEW, APPLE, GOOGLE_LINKED, STAFF]);
await q(`INSERT INTO public.profiles (id, username, is_internal, created_at) VALUES
  ($1, 'Old', false, now() - interval '30 days'), ($2, 'New', false, now()), ($3, 'Apple', false, now()),
  ($4, 'Linked', false, now()), ($5, 'Staff', true, now())`, [OLD, NEW, APPLE, GOOGLE_LINKED, STAFF]);

async function as(uid, amr) {
  const claims = uid ? { sub: uid, role: 'authenticated', ...(amr ? { amr } : {}) } : null;
  await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claims', '${claims ? JSON.stringify(claims) : ''}', false);`);
  if (uid) await db.exec('SET ROLE authenticated');
}
async function tries(sql, params) {
  try { await q(sql, params); return null; } catch (e) { return e.message; }
}
const status = async (uid) => { await as(uid); const r = (await q('SELECT public.email_code_status() AS s')).rows[0].s; await as(null); return r.required; };
const post = async (uid) => { await as(uid); const e = await tries('INSERT INTO public.bounties (poster_id, title) VALUES ($1, $2)', [uid, 'Job']); await as(null); return e; };
const offer = async (uid) => { await as(uid); const e = await tries('INSERT INTO public.bounty_requests (hunter_id) VALUES ($1)', [uid]); await as(null); return e; };
const now = () => Math.floor(Date.now() / 1000);

console.log('Switch off (the default):');
check('a new email account is not asked', (await status(NEW)) === false);
check('a new email account can post', (await post(NEW)) === null);
check('a new email account can offer', (await offer(NEW)) === null);

console.log('Switch on:');
await as(null);
await q(`UPDATE public.posting_policy_config SET email_code_required_since = now() - interval '1 day'`);
check('a new email account is asked', (await status(NEW)) === true);
const refused = await post(NEW);
check('posting is refused with email_code_required', /email_code_required/.test(refused ?? ''), refused);
check('offering is refused with email_code_required', /email_code_required/.test((await offer(NEW)) ?? ''));
check('an account from before the switch is never asked', (await status(OLD)) === false && (await post(OLD)) === null);
check('Apple sign-in is not asked', (await status(APPLE)) === false && (await offer(APPLE)) === null);
check('an email account with Google linked is not asked', (await status(GOOGLE_LINKED)) === false);
check('internal accounts are not asked', (await status(STAFF)) === false);
check('no signed-in user (service role, cron) is not checked', (await tries('INSERT INTO public.bounties (poster_id, title) VALUES ($1, $2)', [NEW, 'Admin job'])) === null);
check('signed out, status says not required', (await status(null)) === false);

console.log('Confirming:');
await as(NEW, [{ method: 'password', timestamp: now() }]);
let e = await tries('SELECT public.confirm_email_code()');
check('a password session cannot confirm', /email_code_not_verified/.test(e ?? ''), e);
await as(NEW, [{ method: 'otp', timestamp: now() - 3600 }]);
e = await tries('SELECT public.confirm_email_code()');
check('an email code from an hour ago is too old', /email_code_not_verified/.test(e ?? ''), e);
await as(NEW);
e = await tries('UPDATE public.profiles SET email_confirmed_by_code_at = now() WHERE id = $1', [NEW]);
await as(null);
const stamp = (await q('SELECT email_confirmed_by_code_at FROM public.profiles WHERE id = $1', [NEW])).rows[0].email_confirmed_by_code_at;
check('the client cannot write the stamp itself', e === null && stamp === null, { e, stamp });
check('still asked after that try', (await status(NEW)) === true);
await as(NEW, [{ method: 'password', timestamp: now() - 600 }, { method: 'otp', timestamp: now() - 30 }]);
e = await tries('SELECT public.confirm_email_code()');
check('a session from an emailed code confirms', e === null, e);
await as(null);
check('no longer asked', (await status(NEW)) === false);
check('now posting works', (await post(NEW)) === null);
check('and offering works', (await offer(NEW)) === null);
await as(NEW);
await q(`UPDATE public.profiles SET username = 'Renamed' WHERE id = $1`, [NEW]);
await q(`UPDATE public.profiles SET email_confirmed_by_code_at = NULL WHERE id = $1`, [NEW]);
await as(null);
check('a later profile edit keeps the stamp, and the client cannot clear it',
  (await q('SELECT email_confirmed_by_code_at IS NOT NULL AS s FROM public.profiles WHERE id = $1', [NEW])).rows[0].s === true);
await as(null);
check('signed out cannot confirm', /not_signed_in/.test((await tries('SELECT public.confirm_email_code()')) ?? ''));

console.log('Grants:');
const can = async (role, fn) => (await q(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS g`, [role, fn])).rows[0].g;
check('the app can ask its status and confirm', (await can('authenticated', 'public.email_code_status()')) && (await can('authenticated', 'public.confirm_email_code()')));
check('signed-out callers cannot', !(await can('anon', 'public.email_code_status()')) && !(await can('anon', 'public.confirm_email_code()')));
check('nobody but the server can ask about another account', !(await can('authenticated', 'public.fn_email_code_required(uuid)')) && !(await can('anon', 'public.fn_email_code_required(uuid)')));
await db.exec(UP);
check('re-applying is safe', (await status(NEW)) === false);

console.log('Rollback:');
await db.exec(DOWN);
await q(`INSERT INTO public.profiles (id, username, created_at) VALUES ('10000000-0000-4000-8000-000000000009', 'Later', now())`);
await q(`INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('10000000-0000-4000-8000-000000000009', '{"provider":"email"}')`);
check('posting works again for a new email account', (await post('10000000-0000-4000-8000-000000000009')) === null);
check('functions removed', (await q(`SELECT count(*)::int AS c FROM pg_proc WHERE proname IN ('email_code_status','confirm_email_code','fn_email_code_required','fn_require_email_code_before_insert','fn_guard_email_confirmed_by_code')`)).rows[0].c === 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
