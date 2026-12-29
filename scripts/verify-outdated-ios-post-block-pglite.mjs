/* scripts/verify-outdated-ios-post-block-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261229160000_refuse_posts_from_outdated_ios_builds.sql
 * on an in-process PostgreSQL (PGlite): new posts from iOS builds below
 * app_version_policy.ios_post_minimum_build are refused, everything else
 * (newer builds, web, Android, service role, setting off) is allowed, and
 * both rollbacks remove it cleanly.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-outdated-ios-post-block-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, 'supabase', p), 'utf8').replace(/\r\n/g, '\n');

const POLICY = '20261130120000_app_version_policy';
const NAME = '20261229160000_refuse_posts_from_outdated_ios_builds';
const U = '00000000-0000-4000-8000-0000000000a1';

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const db = await PGlite.create();
await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role' $$;
CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TABLE public.bounties (id serial PRIMARY KEY, poster_id uuid, title text);
GRANT INSERT, SELECT ON public.bounties TO authenticated, service_role;
GRANT USAGE ON SEQUENCE public.bounties_id_seq TO authenticated, service_role;
`);
await db.exec(read(`migrations/${POLICY}.sql`));
await db.exec(read(`migrations/${NAME}.sql`));
await db.exec(`UPDATE public.app_version_policy SET ios_latest_version = '2.2.6', ios_minimum_version = '2.2.6', force_update_enabled = true WHERE id = 1`);

const IOS = (build) => `BOUNTY/${build} CFNetwork/3896.200.61 Darwin/27.2.0`;

/** Inserts one bounty as `role` with the given User-Agent; returns { ok } or { code, message, hint }. */
async function post(role, userAgent) {
  const headers = userAgent === undefined ? '' : JSON.stringify({ 'user-agent': userAgent });
  await db.exec(`SET ROLE ${role};
    SELECT set_config('request.jwt.claims', '${JSON.stringify({ sub: U, role })}', false);
    SELECT set_config('request.headers', '${headers.replace(/'/g, "''")}', false);`);
  try {
    await db.query(`INSERT INTO public.bounties (poster_id, title) VALUES ('${U}', 'Trash run')`);
    return { ok: true };
  } catch (e) {
    return { code: e.code, message: e.message, hint: e.hint };
  } finally {
    await db.exec('RESET ROLE');
  }
}
const setMin = (v) => db.exec(`UPDATE public.app_version_policy SET ios_post_minimum_build = ${v} WHERE id = 1`);

// Off by default: shipping the migration changes nothing.
let r = await post('authenticated', IOS(107));
check('off by default: build 107 can still post', r.ok, r);

await setMin(118);
r = await post('authenticated', IOS(107));
check('on: iOS 2.1.4 (107) is refused with check_violation', r.code === '23514', r);
check('the refusal carries hint app_update_required', r.hint === 'app_update_required', r);
check('the message avoids the words that send the app to the service-role relay',
  !/row level security|RLS|permission denied|not authorized/i.test(r.message || ''), r);
for (const b of [70, 102, 104, 115, 117]) {
  r = await post('authenticated', IOS(b));
  check(`on: iOS build ${b} is refused`, r.code === '23514', r);
}
r = await post('authenticated', IOS(118));
check('on: iOS 2.2.6 (118) posts', r.ok, r);
r = await post('authenticated', IOS(119));
check('on: a newer build posts', r.ok, r);
r = await post('authenticated', 'okhttp/4.12.0');
check('on: Android (no build in User-Agent) posts', r.ok, r);
r = await post('authenticated', 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15');
check('on: Safari on iPhone (web) posts', r.ok, r);
r = await post('authenticated', undefined);
check('on: no request headers at all posts (fails open)', r.ok, r);
r = await post('authenticated', 'BOUNTY/abc CFNetwork/1 Darwin/1');
check('on: unreadable build posts (fails open)', r.ok, r);
r = await post('service_role', IOS(107));
check('on: service role (Edge Functions) is never blocked', r.ok, r);

await db.exec(`UPDATE public.app_version_policy SET force_update_enabled = false WHERE id = 1`);
r = await post('authenticated', IOS(107));
check('force_update_enabled = false turns it off too', r.ok, r);
await db.exec(`UPDATE public.app_version_policy SET force_update_enabled = true WHERE id = 1`);

let threw = false;
try { await setMin(0); } catch (e) { threw = e.code === '23514'; }
check('a zero or negative minimum build is refused by the CHECK', threw);

const n = (await db.query('SELECT count(*)::int AS n FROM public.bounties')).rows[0].n;
check('only the allowed posts were written', n === 9, n);

// Re-applying the migration is harmless.
await db.exec(read(`migrations/${NAME}.sql`));
r = await post('authenticated', IOS(107));
check('re-applying keeps the setting and the block', r.code === '23514', r);

for (const env of ['staging', 'production']) {
  await db.exec(read(`rollbacks/${env}/${NAME}.down.sql`));
  r = await post('authenticated', IOS(107));
  check(`${env} rollback: build 107 posts again`, r.ok, r);
  const col = (await db.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'app_version_policy' AND column_name = 'ios_post_minimum_build'`)).rows[0].n;
  check(`${env} rollback drops the column`, col === 0, col);
  const fn = (await db.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('refuse_bounty_from_outdated_ios_client', 'ios_build_from_user_agent')`)).rows[0].n;
  check(`${env} rollback drops both functions`, fn === 0, fn);
  await db.exec(read(`migrations/${NAME}.sql`));
  await setMin(118);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
