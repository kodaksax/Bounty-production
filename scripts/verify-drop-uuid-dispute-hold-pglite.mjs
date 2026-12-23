/* scripts/verify-drop-uuid-dispute-hold-pglite.mjs
 *
 * Runs 20261223180000_drop_uuid_dispute_hold_overloads.sql (#1315) on an
 * in-process PostgreSQL (PGlite).
 *
 * PostgREST resolves an RPC by name and argument names, so two functions that
 * differ only in argument type are ambiguous to it (PGRST203). PGlite has no
 * PostgREST; the checks use the two things that stand in for it:
 *   - how many functions share a name and argument names (PostgREST's view)
 *   - an untyped call, SELECT fn('1'), which Postgres also can't resolve when
 *     both an integer and a uuid version exist (services/api calls it that way)
 *
 * Checks:
 *   - before: both names are ambiguous (the defect)
 *   - after: one candidate each; the integer functions still work and keep
 *     their grants; running it again changes nothing
 *   - it refuses to drop anything where bounty_disputes.id is uuid, or where
 *     an integer version is missing
 *   - each rollback (staging, production) puts back what that project had,
 *     EXECUTE for service_role only
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-drop-uuid-dispute-hold-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const UP = read('supabase/migrations/20261223180000_drop_uuid_dispute_hold_overloads.sql');
const DOWN_STAGING = read('supabase/rollbacks/staging/20261223180000_drop_uuid_dispute_hold_overloads.down.sql');
const DOWN_PROD = read('supabase/rollbacks/production/20261223180000_drop_uuid_dispute_hold_overloads.down.sql');

const POSTER = '00000000-0000-4000-8000-0000000000a1';
const JOB = '00000000-0000-4000-8000-000000000001';

const roles = `
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;`;

const tables = (idType) => `
CREATE TABLE public.profiles (id uuid PRIMARY KEY, balance numeric NOT NULL DEFAULT 0, balance_on_hold numeric NOT NULL DEFAULT 0, updated_at timestamptz);
CREATE TABLE public.bounties (id uuid PRIMARY KEY, user_id uuid, amount numeric);
CREATE TABLE public.bounty_disputes (
  id ${idType === 'integer' ? 'serial' : 'uuid DEFAULT gen_random_uuid()'} PRIMARY KEY,
  bounty_id uuid, status text NOT NULL DEFAULT 'open', hold_amount numeric NOT NULL DEFAULT 0);
INSERT INTO public.profiles (id, balance) VALUES ('${POSTER}', 50);
INSERT INTO public.bounties VALUES ('${JOB}', '${POSTER}', 20);`;

// The live integer versions, reduced to what these checks need (production's
// fn_open_dispute_hold(integer) is a no-op past the lookup, as here).
const integerFns = `
CREATE FUNCTION public.fn_close_dispute_hold(p_dispute_id integer, p_new_status text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  UPDATE public.bounty_disputes SET status = p_new_status, hold_amount = 0 WHERE id = p_dispute_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Dispute % not found', p_dispute_id USING ERRCODE = 'P0002'; END IF;
END $$;
CREATE FUNCTION public.fn_open_dispute_hold(p_dispute_id integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  PERFORM 1 FROM public.bounty_disputes WHERE id = p_dispute_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Dispute % not found', p_dispute_id USING ERRCODE = 'P0002'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.fn_close_dispute_hold(integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_close_dispute_hold(integer, text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_open_dispute_hold(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_open_dispute_hold(integer) TO authenticated, service_role;`;

let failures = 0;
const check = (label, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? `\n      ${detail}` : ''}`);
};

async function errorOf(db, sql) {
  try {
    await db.exec(sql);
    return null;
  } catch (e) {
    return e.message;
  }
}

// PostgREST's view: functions per name with the same argument names.
async function candidates(db, name) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = $1`,
    [name]
  );
  return rows[0].n;
}

async function hasFn(db, sig) {
  const { rows } = await db.query(`SELECT to_regprocedure($1) IS NOT NULL AS ok`, [sig]);
  return rows[0].ok;
}

async function canExec(db, role, sig) {
  const { rows } = await db.query(`SELECT has_function_privilege($1, to_regprocedure($2), 'EXECUTE') AS ok`, [role, sig]);
  return rows[0].ok;
}

async function fresh(idType = 'integer') {
  const db = new PGlite();
  await db.exec(roles + tables(idType));
  return db;
}

// --- staging shape: integer + both uuid versions --------------------------
{
  const db = await fresh();
  await db.exec(integerFns);
  await db.exec(DOWN_STAGING); // the uuid versions, as staging has them
  await db.exec(`INSERT INTO public.bounty_disputes (bounty_id, status) VALUES ('${JOB}', 'under_review');`);

  console.log('-- before (staging shape)');
  check('fn_close_dispute_hold has two candidates (PostgREST: PGRST203)', (await candidates(db, 'fn_close_dispute_hold')) === 2);
  check('fn_open_dispute_hold has two candidates (PostgREST: PGRST203)', (await candidates(db, 'fn_open_dispute_hold')) === 2);
  const ambClose = await errorOf(db, `SELECT public.fn_close_dispute_hold('1', 'resolved_poster_wins');`);
  check('an untyped fn_close_dispute_hold call is ambiguous', /not unique/i.test(ambClose ?? ''), ambClose ?? 'no error');
  const ambOpen = await errorOf(db, `SELECT public.fn_open_dispute_hold('1');`);
  check('an untyped fn_open_dispute_hold call is ambiguous (services/api)', /not unique/i.test(ambOpen ?? ''), ambOpen ?? 'no error');

  console.log('-- migration');
  const upErr = await errorOf(db, UP);
  check('migration applies', upErr === null, upErr ?? '');
  check('fn_close_dispute_hold(uuid, text) is gone', !(await hasFn(db, 'public.fn_close_dispute_hold(uuid,text)')));
  check('fn_open_dispute_hold(uuid) is gone', !(await hasFn(db, 'public.fn_open_dispute_hold(uuid)')));
  check('one fn_close_dispute_hold candidate left', (await candidates(db, 'fn_close_dispute_hold')) === 1);
  check('one fn_open_dispute_hold candidate left', (await candidates(db, 'fn_open_dispute_hold')) === 1);
  check('signed-in callers keep EXECUTE on fn_close_dispute_hold(integer, text)', await canExec(db, 'authenticated', 'public.fn_close_dispute_hold(integer,text)'));
  check('anon still has no EXECUTE on fn_close_dispute_hold(integer, text)', !(await canExec(db, 'anon', 'public.fn_close_dispute_hold(integer,text)')));

  const closeErr = await errorOf(db, `SELECT public.fn_close_dispute_hold('1', 'resolved_poster_wins');`);
  check('the same untyped call now reaches the integer version', closeErr === null, closeErr ?? '');
  const { rows: st } = await db.query(`SELECT status FROM public.bounty_disputes WHERE id = 1`);
  check('and it updates the dispute', st[0]?.status === 'resolved_poster_wins', JSON.stringify(st));
  const openErr = await errorOf(db, `SELECT public.fn_open_dispute_hold('1');`);
  check('an untyped fn_open_dispute_hold call now resolves', openErr === null, openErr ?? '');

  const againErr = await errorOf(db, UP);
  check('running it again changes nothing', againErr === null && (await candidates(db, 'fn_close_dispute_hold')) === 1, againErr ?? '');

  console.log('-- staging rollback');
  const downErr = await errorOf(db, DOWN_STAGING);
  check('staging rollback applies', downErr === null, downErr ?? '');
  check('both uuid versions are back', (await hasFn(db, 'public.fn_close_dispute_hold(uuid,text)')) && (await hasFn(db, 'public.fn_open_dispute_hold(uuid)')));
  check('restored versions: service_role only', (await canExec(db, 'service_role', 'public.fn_close_dispute_hold(uuid,text)'))
    && !(await canExec(db, 'authenticated', 'public.fn_close_dispute_hold(uuid,text)'))
    && !(await canExec(db, 'anon', 'public.fn_open_dispute_hold(uuid)'))
    && !(await canExec(db, 'authenticated', 'public.fn_open_dispute_hold(uuid)')));
  await db.close();
}

// --- production shape: integer + fn_open_dispute_hold(uuid) only ----------
{
  const db = await fresh();
  await db.exec(integerFns);
  await db.exec(DOWN_PROD);
  console.log('-- production shape');
  check('before: fn_open_dispute_hold has two candidates', (await candidates(db, 'fn_open_dispute_hold')) === 2);
  check('before: fn_close_dispute_hold has one', (await candidates(db, 'fn_close_dispute_hold')) === 1);
  const upErr = await errorOf(db, UP);
  check('migration applies where only one uuid version exists', upErr === null, upErr ?? '');
  check('after: one fn_open_dispute_hold candidate', (await candidates(db, 'fn_open_dispute_hold')) === 1);
  const downErr = await errorOf(db, DOWN_PROD);
  check('production rollback applies', downErr === null, downErr ?? '');
  check('it restores fn_open_dispute_hold(uuid) only', (await hasFn(db, 'public.fn_open_dispute_hold(uuid)'))
    && !(await hasFn(db, 'public.fn_close_dispute_hold(uuid,text)')));
  check('restored version: service_role only', (await canExec(db, 'service_role', 'public.fn_open_dispute_hold(uuid)'))
    && !(await canExec(db, 'authenticated', 'public.fn_open_dispute_hold(uuid)')));
  await db.close();
}

// --- guards ----------------------------------------------------------------
{
  const db = await fresh('uuid');
  await db.exec(DOWN_STAGING.replace(/\bBEGIN;|\bCOMMIT;/g, ''));
  await db.exec(integerFns);
  const err = await errorOf(db, UP);
  check('refuses where bounty_disputes.id is uuid', /not integer/i.test(err ?? ''), err ?? 'no error');
  check('and drops nothing there', (await hasFn(db, 'public.fn_close_dispute_hold(uuid,text)')) && (await hasFn(db, 'public.fn_open_dispute_hold(uuid)')));
  await db.close();
}
{
  const db = await fresh();
  await db.exec(DOWN_STAGING); // uuid versions only, no integer ones
  const err = await errorOf(db, UP);
  check('refuses where an integer version is missing', /integer dispute-hold functions are missing/i.test(err ?? ''), err ?? 'no error');
  check('and drops nothing there', (await hasFn(db, 'public.fn_open_dispute_hold(uuid)')));
  await db.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
