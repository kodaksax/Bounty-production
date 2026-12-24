/* scripts/verify-rehire-invite-pglite.mjs
 *
 * Functional checks for supabase/migrations/20261223210000_rehire_invite.sql
 * (#1317) on an in-process PostgreSQL (PGlite): who may tell a past helper
 * about a new job, what the notice says, once per job and helper, the widened
 * type check, grants, re-apply and rollback.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-rehire-invite-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const UP = read('supabase/migrations/20261223210000_rehire_invite.sql');
const DOWN = read('supabase/rollbacks/production/20261223210000_rehire_invite.down.sql');
const BLOCKS = read('supabase/migrations/20260725150000_trust_safety_hardening.sql');

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const POSTER = '11111111-1111-4111-8111-111111111111';
const HELPER = '22222222-2222-4222-8222-222222222222';
const STRANGER = '33333333-3333-4333-8333-333333333333';
const NEWJOB = 'b0000000-0000-4000-8000-000000000001';
const CLOSED = 'b0000000-0000-4000-8000-000000000002';

const isBlockedPair = BLOCKS.slice(BLOCKS.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_pair'), BLOCKS.indexOf('REVOKE ALL ON FUNCTION public.is_blocked_pair'));
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
  CREATE TABLE public.profiles (id uuid PRIMARY KEY, username text, account_status text);
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, title text, status text, poster_id uuid, user_id uuid, accepted_by uuid);
  CREATE TABLE public.blocked_users (blocker_id uuid, blocked_id uuid);
  CREATE TABLE public.notifications_outbox (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipients jsonb, title text, body text, data jsonb, bounty_id text);
  CREATE TABLE public.notifications (id serial PRIMARY KEY, type text,
    CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['message'::text, 'application'::text, 'bounty_expiry'::text])));
  ${isBlockedPair}
  INSERT INTO public.profiles VALUES ('${POSTER}', 'lee_posts', 'active'), ('${HELPER}', 'ana_helps', 'active'), ('${STRANGER}', 'sam', 'active');
  INSERT INTO public.bounties VALUES
    ('${NEWJOB}', 'Mow the lawn again', 'open', '${POSTER}', '${POSTER}', NULL),
    ('${CLOSED}', 'Old job', 'cancelled', '${POSTER}', '${POSTER}', NULL),
    ('b0000000-0000-4000-8000-000000000003', 'Mow the lawn', 'completed', '${POSTER}', '${POSTER}', '${HELPER}'),
    ('b0000000-0000-4000-8000-000000000004', 'Paint', 'in_progress', '${POSTER}', '${POSTER}', '${STRANGER}');
`);
await db.exec(UP);

const as = (uid) => q("SELECT set_config('test.uid', $1, false)", [uid ?? '']);
async function invite(bounty, helper) {
  try { return (await q('SELECT public.invite_past_helper($1, $2) AS r', [bounty, helper])).rows[0].r; }
  catch (e) { return 'ERR:' + e.message; }
}
const outbox = async () => (await q('SELECT * FROM public.notifications_outbox')).rows;

await as(POSTER);
check('the poster can tell a helper who completed a job for them', (await invite(NEWJOB, HELPER)) === 'sent');
const [row] = await outbox();
check('sent to that helper only', JSON.stringify(row?.recipients) === JSON.stringify([HELPER]), row?.recipients);
check('title names the poster', row?.title === 'lee_posts posted a job like last time', row?.title);
check('body names the job and asks for an offer', row?.body === 'Mow the lawn again. Take a look and offer if you can help.', row?.body);
check('typed rehire_invite with the job (the tap opens the job page)', row?.data?.type === 'rehire_invite' && row?.data?.bounty_id === NEWJOB && row?.bounty_id === NEWJOB, row?.data);
check('a second tap sends nothing more', (await invite(NEWJOB, HELPER)) === 'already_sent' && (await outbox()).length === 1);

check('a helper who never completed a job for them is refused (in progress does not count)', (await invite(NEWJOB, STRANGER)).includes('not_a_past_helper'));
check('the poster cannot invite themselves', (await invite(NEWJOB, POSTER)).includes('not_a_past_helper'));
check('a job that is not open is refused', (await invite(CLOSED, HELPER)).includes('job_not_open'));
await as(HELPER);
check('someone else cannot use the poster\'s job', (await invite(NEWJOB, HELPER)).includes('not_your_job'));
await as(null);
check('signed out is refused', (await invite(NEWJOB, HELPER)).includes('not_signed_in'));

await q('DELETE FROM public.notifications_outbox');
await as(POSTER);
await q(`INSERT INTO public.blocked_users VALUES ($1, $2)`, [HELPER, POSTER]);
check('refused when the helper has blocked the poster', (await invite(NEWJOB, HELPER)).includes('helper_unavailable'));
await q('DELETE FROM public.blocked_users');
await q(`UPDATE public.profiles SET account_status = 'suspended' WHERE id = $1`, [HELPER]);
check('refused when the helper is suspended', (await invite(NEWJOB, HELPER)).includes('helper_unavailable'));
check('nothing was sent by refused calls', (await outbox()).length === 0);
await q(`UPDATE public.profiles SET account_status = 'active' WHERE id = $1`, [HELPER]);

let typeOk = true;
try { await q(`INSERT INTO public.notifications (type) VALUES ('rehire_invite')`); } catch { typeOk = false; }
check('the bell accepts rehire_invite', typeOk);
let oldOk = true;
try { await q(`INSERT INTO public.notifications (type) VALUES ('message'), ('bounty_expiry')`); } catch { oldOk = false; }
check('existing types still accepted', oldOk);
let badRefused = false;
try { await q(`INSERT INTO public.notifications (type) VALUES ('nonsense')`); } catch { badRefused = true; }
check('unknown types still refused', badRefused);

const grant = async (role) => (await q(`SELECT has_function_privilege($1, 'public.invite_past_helper(uuid,uuid)', 'EXECUTE') AS g`, [role])).rows[0].g;
check('anon cannot call it', (await grant('anon')) === false);
check('authenticated can', (await grant('authenticated')) === true);

await db.exec(UP);
const def = (await q(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'notifications_type_check'`)).rows[0].d;
check('re-applying does not add the type twice', (def.match(/rehire_invite/g) || []).length === 1, def);

await db.exec(DOWN);
check('rollback drops the RPC', (await q(`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'invite_past_helper'`)).rows[0].c === 0);

// Fail closed: a database whose check allows a type the rebuild lacks keeps it.
await db.exec(`DELETE FROM public.notifications; ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
  ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['message'::text, 'local_only_type'::text]));`);
let guarded = '';
try { await db.exec(UP); } catch (e) { guarded = e.message; await db.exec('ROLLBACK'); }
check('refuses to run when it would drop a type this database allows, and names it', /would drop: local_only_type/.test(guarded), guarded);
const kept = (await q(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'notifications_type_check'`)).rows[0].d;
check('...and leaves that database\'s check as it was', /local_only_type/.test(kept) && !/rehire_invite/.test(kept), kept);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
