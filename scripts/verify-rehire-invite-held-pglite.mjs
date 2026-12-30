/* scripts/verify-rehire-invite-held-pglite.mjs
 *
 * Functional checks for
 * supabase/migrations/20261229120000_rehire_invite_skips_held_jobs.sql (#1317)
 * on an in-process PostgreSQL (PGlite): "Tell <name>" refuses a job that
 * moderation is holding, still sends for a clean or approved one, re-applies
 * cleanly, and the rollback restores the earlier behaviour.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-rehire-invite-held-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const BASE = read('supabase/migrations/20261223210000_rehire_invite.sql');
const UP = read('supabase/migrations/20261229120000_rehire_invite_skips_held_jobs.sql');
const DOWN = read('supabase/rollbacks/production/20261229120000_rehire_invite_skips_held_jobs.down.sql');
const BLOCKS = read('supabase/migrations/20260725150000_trust_safety_hardening.sql');
const VISIBILITY = read('supabase/migrations/20261223170000_bounty_visibility_broadcast.sql');

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const POSTER = '11111111-1111-4111-8111-111111111111';
const HELPER = '22222222-2222-4222-8222-222222222222';
const JOB = 'b0000000-0000-4000-8000-000000000001';

const slice = (src, from, to) => src.slice(src.indexOf(from), src.indexOf(to));
const isBlockedPair = slice(BLOCKS, 'CREATE OR REPLACE FUNCTION public.is_blocked_pair', 'REVOKE ALL ON FUNCTION public.is_blocked_pair');
const isHeld = slice(VISIBILITY, 'CREATE OR REPLACE FUNCTION public.fn_moderation_state_is_held', 'REVOKE ALL ON FUNCTION public.fn_moderation_state_is_held');
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
  CREATE TABLE public.profiles (id uuid PRIMARY KEY, username text, account_status text);
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, title text, status text, poster_id uuid, user_id uuid, accepted_by uuid);
  CREATE TABLE public.bounty_moderation (bounty_id uuid PRIMARY KEY, state text NOT NULL);
  CREATE TABLE public.blocked_users (blocker_id uuid, blocked_id uuid);
  CREATE TABLE public.notifications_outbox (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipients jsonb, title text, body text, data jsonb, bounty_id text);
  CREATE TABLE public.notifications (id serial PRIMARY KEY, type text,
    CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['message'::text])));
  ${isBlockedPair}
  ${isHeld}
  INSERT INTO public.profiles VALUES ('${POSTER}', 'lee_posts', 'active'), ('${HELPER}', 'ana_helps', 'active');
  INSERT INTO public.bounties VALUES
    ('${JOB}', 'Mow the lawn again', 'open', '${POSTER}', '${POSTER}', NULL),
    ('b0000000-0000-4000-8000-000000000003', 'Mow the lawn', 'completed', '${POSTER}', '${POSTER}', '${HELPER}');
`);
await db.exec(BASE);
await db.exec(UP);

await q("SELECT set_config('test.uid', $1, false)", [POSTER]);
async function invite() {
  try { return (await q('SELECT public.invite_past_helper($1, $2) AS r', [JOB, HELPER])).rows[0].r; }
  catch (e) { return 'ERR:' + e.message; }
}
const queued = async () => (await q('SELECT count(*)::int AS c FROM public.notifications_outbox')).rows[0].c;
const setState = (state) => q(
  `INSERT INTO public.bounty_moderation VALUES ($1, $2) ON CONFLICT (bounty_id) DO UPDATE SET state = EXCLUDED.state`, [JOB, state]);

for (const state of ['flagged', 'under_review', 'hidden', 'removed']) {
  await setState(state);
  check(`a job ${state} by moderation is refused as job_held_for_review`, (await invite()).includes('job_held_for_review'));
}
check('nothing was queued for a held job', (await queued()) === 0);

await setState('approved');
check('an approved job sends', (await invite()) === 'sent');
await q('DELETE FROM public.notifications_outbox');
await q('DELETE FROM public.bounty_moderation');
check('a job with no moderation row sends', (await invite()) === 'sent');
check('the other rules still hold: a second tap is already_sent', (await invite()) === 'already_sent');

const grant = async (role) => (await q(`SELECT has_function_privilege($1, 'public.invite_past_helper(uuid,uuid)', 'EXECUTE') AS g`, [role])).rows[0].g;
check('anon still cannot call it', (await grant('anon')) === false);
check('authenticated still can', (await grant('authenticated')) === true);

await db.exec(UP);
check('re-applying works', true);

await db.exec(DOWN);
await q('DELETE FROM public.notifications_outbox');
await setState('flagged');
check('rollback restores the earlier body (a held job sends again)', (await invite()) === 'sent');
check('rollback keeps the grants', (await grant('anon')) === false && (await grant('authenticated')) === true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
