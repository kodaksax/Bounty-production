#!/usr/bin/env node
/* scripts/verify-server-only-functions-pglite.mjs
 *
 * Who may call what (#1218, #1220), on an in-process PostgreSQL (PGlite), for
 *   20261216150000_server_only_functions.sql
 *
 * Starts from what Postgres and Supabase do by default, a database nobody has
 * locked down, applies the migration and checks each door as each role. Also: the log budget, that a database missing
 * some of these objects is fine, and rollback.
 *
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-server-only-functions-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, 'supabase', p), 'utf8').replace(/\r\n/g, '\n');
const NAME = '20261216150000_server_only_functions';
const migration = read(`migrations/${NAME}.sql`);
const grab = (file, name) => {
  const sql = read(`migrations/${file}`);
  const a = sql.lastIndexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  const tag = /\bAS\s+(\$[a-zA-Z_]*\$)/.exec(sql.slice(a));
  const end = sql.indexOf(tag[1], a + tag.index + tag[0].length) + tag[1].length;
  return sql.slice(a, sql.indexOf(';', end - 1) + 1);
};

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n       got ${JSON.stringify(detail)}`}`);
};
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [POSTER, HELPER, STRANGER, JOB] = [1, 2, 3, 9].map(id);

const ROLES = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT current_setting('test.role', true) $$;
  -- What Supabase does for everything made in public.
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
`;
const CORE = `
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, status text, poster_id uuid, accepted_by uuid);
  CREATE TABLE public.bounty_cancellations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, requester_id uuid, requester_type text, reason text, status text DEFAULT 'pending');
  ALTER TABLE public.bounty_cancellations ENABLE ROW LEVEL SECURITY;
  CREATE POLICY bounty_cancellations_select_related ON public.bounty_cancellations FOR SELECT TO authenticated USING (true);
  CREATE POLICY bounty_cancellations_insert_related ON public.bounty_cancellations FOR INSERT TO authenticated WITH CHECK (requester_id = auth.uid());
  CREATE TABLE public.client_logs (id bigserial PRIMARY KEY, level text, message text, metadata jsonb, user_id uuid, created_at timestamptz DEFAULT now());
  ALTER TABLE public.client_logs ENABLE ROW LEVEL SECURITY;
  CREATE FUNCTION public.fn_close_dispute_hold(p_dispute_id integer, p_new_status text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT $$;
  ${grab('20261204120000_client_error_observability.sql', 'write_client_log')}
`;

const db = await PGlite.create();
const rows = async (sql, p) => (await db.query(sql, p)).rows;
/** Runs one statement as a role, undone afterwards unless keep. Returns null or the error. */
async function as(role, uid, sql, params, { keep = false } = {}) {
  let error = null;
  await db.exec('BEGIN');
  try {
    await db.query(`SELECT set_config('test.uid', $1, true), set_config('test.role', $2, true)`, [uid ?? '', role]);
    await db.exec(`SET LOCAL ROLE ${role}`);
    await db.query(sql, params);
  } catch (e) {
    error = e.message;
  }
  await db.exec(error || !keep ? 'ROLLBACK' : 'COMMIT');
  return error;
}

await db.exec(ROLES);
await db.exec(CORE);
await db.exec(`
  CREATE TABLE public.sent (title text);
  CREATE TABLE public.blocked_users (blocker_id uuid, blocked_id uuid);
  CREATE TABLE public.users (id uuid, stripe_account_id text);
  CREATE POLICY "Enable read access for all users" ON public.users FOR SELECT USING (true);
  CREATE FUNCTION public.fn_digest_unresolved_findings() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ INSERT INTO public.sent VALUES ('digest') $$;
  CREATE FUNCTION public.fn_remind_pending_hunter_ratings() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ INSERT INTO public.sent VALUES ('remind') $$;
  CREATE FUNCTION public.enqueue_bundled_notification(p_recipients jsonb, p_bundle_key text, p_window integer, p_title text, p_body text, p_data jsonb, p_bounty_id text DEFAULT NULL) RETURNS void
    LANGUAGE sql SECURITY DEFINER AS $$ INSERT INTO public.sent VALUES (p_title) $$;
  CREATE FUNCTION public.fn_compute_bounty_quality_score(p_bounty_id uuid) RETURNS smallint LANGUAGE sql SECURITY DEFINER AS $$ SELECT 80::smallint $$;
  CREATE FUNCTION public.assert_profile_balance_not_frozen(p_profile_id uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT $$;
  CREATE FUNCTION public.notify_process_notification(_payload jsonb) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT $$;
  CREATE FUNCTION public.fn_close_dispute_hold(p_dispute_id uuid, p_new_status text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT $$;
  ${grab('20260725150000_trust_safety_hardening.sql', 'is_blocked_pair')}
  -- Callers that must keep working: a trigger function and a policy helper.
  CREATE TABLE public.messages (id bigserial PRIMARY KEY, sender_id uuid, body text);
  CREATE FUNCTION public.handle_new_message_notification() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN PERFORM public.enqueue_bundled_notification('[]'::jsonb, 'k', 60, 'message', NEW.body, '{}'::jsonb, NULL); RETURN NEW; END $$;
  CREATE TRIGGER t AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.handle_new_message_notification();
  CREATE FUNCTION public.conversation_has_block(p_other uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT public.is_blocked_pair(auth.uid(), p_other) $$;
  -- The only way to file a request, as 20260908020000 has it (shortened).
  CREATE FUNCTION public.request_bounty_cancellation(p_bounty_id uuid, p_reason text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM public.bounties WHERE id = p_bounty_id AND accepted_by = auth.uid()) THEN RAISE EXCEPTION 'only the accepted hunter may request cancellation'; END IF;
      INSERT INTO public.bounty_cancellations (bounty_id, requester_id, requester_type, reason) VALUES (p_bounty_id, auth.uid(), 'hunter', p_reason);
    END $$;
  INSERT INTO public.bounties VALUES ('${JOB}', 'in_progress', '${POSTER}', '${HELPER}');
  INSERT INTO public.blocked_users VALUES ('${POSTER}', '${STRANGER}');
`);

const SEND = `SELECT public.enqueue_bundled_notification('["${HELPER}"]'::jsonb, 'x', 60, 'anything', 'at all', '{}'::jsonb, NULL)`;
const DOORS = {
  'run the findings digest': `SELECT public.fn_digest_unresolved_findings()`,
  'run the rating reminders': `SELECT public.fn_remind_pending_hunter_ratings()`,
  'queue a notice': SEND,
  'score a job': `SELECT public.fn_compute_bounty_quality_score('${JOB}')`,
  'ask whether someone\'s balance is frozen': `SELECT public.assert_profile_balance_not_frozen('${POSTER}')`,
  'use the old webhook relay': `SELECT public.notify_process_notification('{}'::jsonb)`,
  'use the old dispute RPC': `SELECT public.fn_close_dispute_hold('${JOB}'::uuid, 'closed')`,
  'ask who blocked whom': `SELECT public.is_blocked_pair('${POSTER}', '${STRANGER}')`,
  'read the old users table': `SELECT * FROM public.users`,
};
const file = (type) => `INSERT INTO public.bounty_cancellations (bounty_id, requester_id, requester_type) VALUES ('${JOB}', auth.uid(), '${type}')`;

console.log('== by default');
{
  const open = [];
  for (const [label, sql] of Object.entries(DOORS)) if (!(await as('anon', null, sql))) open.push(label);
  check('a signed-out caller can do all nine', open.length === 9, open);
  check('a poster can file a request nobody can finish', (await as('authenticated', POSTER, file('poster'))) === null);
}
await db.exec(migration);
await db.exec(migration);

console.log('== after');
for (const [label, sql] of Object.entries(DOORS)) {
  const results = [await as('anon', null, sql), await as('authenticated', STRANGER, sql)];
  check(`closed to everyone outside: ${label}`, results.every((e) => /permission denied/.test(e ?? '')), results);
}
check('the server still can', (await as('service_role', null, SEND)) === null && (await as('service_role', null, `SELECT public.fn_digest_unresolved_findings()`)) === null);
{
  await db.exec(`GRANT USAGE ON SEQUENCE public.messages_id_seq TO authenticated`);
  const before = (await rows(`SELECT count(*)::int AS n FROM public.sent`))[0].n;
  const err = await as('authenticated', HELPER, `INSERT INTO public.messages (sender_id, body) VALUES ('${HELPER}', 'hi')`, [], { keep: true });
  check('a message still sends its notice, though the sender can\'t', err === null && (await rows(`SELECT count(*)::int AS n FROM public.sent`))[0].n === before + 1, err);
}
check('checking my own conversation for a block still works', (await as('authenticated', STRANGER, `SELECT public.conversation_has_block('${POSTER}')`)) === null);
check('signed out can\'t touch a dispute hold', /permission denied/.test((await as('anon', null, `SELECT public.fn_close_dispute_hold(1, 'closed')`)) ?? ''));
check('...and a signed-in admin still reaches its own check', (await as('authenticated', STRANGER, `SELECT public.fn_close_dispute_hold(1, 'closed')`)) === null);

console.log('== requests to cancel');
check('a poster can\'t insert one', /row-level security/.test((await as('authenticated', POSTER, file('poster'))) ?? ''));
check('nor can the helper, directly', /row-level security/.test((await as('authenticated', HELPER, file('hunter'))) ?? ''));
check('the helper files one through the RPC', (await as('authenticated', HELPER, `SELECT public.request_bounty_cancellation('${JOB}', 'car broke down')`)) === null);
check('anyone else is refused by it', /only the accepted hunter/.test((await as('authenticated', POSTER, `SELECT public.request_bounty_cancellation('${JOB}', 'x')`)) ?? ''));
check('both sides can still read them', (await as('authenticated', POSTER, `SELECT * FROM public.bounty_cancellations`)) === null);

console.log('== log budget');
{
  const log = (uid, message = 'line') => as(uid ? 'authenticated' : 'anon', uid, `SELECT public.write_client_log('info', $1, '{}'::jsonb)`, [message], { keep: true });
  const count = async (where) => (await rows(`SELECT count(*)::int AS n FROM public.client_logs WHERE ${where}`))[0].n;
  check('signed out can log', (await log(null)) === null && (await count('user_id IS NULL')) === 1);
  check('a bad line is still refused', /Invalid client log payload/.test((await as('anon', null, `SELECT public.write_client_log('debug', 'x', '{}'::jsonb)`)) ?? ''));
  await db.query(`INSERT INTO public.client_logs (level, message, metadata) SELECT 'info', 'flood', '{}'::jsonb FROM generate_series(1, 2999)`);
  for (let i = 0; i < 4; i += 1) await log(null, 'over');
  check('signed-out lines stop at 3,000 an hour, with one line saying so', (await count('user_id IS NULL')) === 3001 && (await count(`message LIKE 'Client log budget%'`)) === 1 && (await count(`message = 'over'`)) === 0, await count('user_id IS NULL'));
  check('...without an error for the caller', (await log(null, 'over')) === null);
  check('...and without using up anyone\'s own', (await log(HELPER)) === null && (await count(`user_id = '${HELPER}'`)) === 1);
  await db.query(`INSERT INTO public.client_logs (level, message, metadata, user_id) SELECT 'info', 'flood', '{}'::jsonb, '${HELPER}' FROM generate_series(1, 1200)`);
  await log(HELPER, 'mine');
  check('one person\'s stop at 1,000, others carry on', (await count(`message = 'mine'`)) === 0 && (await log(POSTER, 'theirs')) === null && (await count(`message = 'theirs'`)) === 1);
  await db.query(`UPDATE public.client_logs SET created_at = now() - interval '61 minutes'`);
  await log(null, 'later');
  check('an hour later it opens again', (await count(`message = 'later'`)) === 1);
}

console.log('== other databases');
{
  // One that never had the older objects, and one where a policy still uses the
  // block check directly.
  const bare = await PGlite.create();
  await bare.exec(ROLES);
  await bare.exec(CORE);
  await bare.exec(migration);
  check('applies where the older objects never existed', true);
  await bare.exec(`
    CREATE TABLE public.blocked_users (blocker_id uuid, blocked_id uuid);
    ${grab('20260725150000_trust_safety_hardening.sql', 'is_blocked_pair')}
    CREATE TABLE public.notes (author uuid);
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY p ON public.notes FOR SELECT USING (NOT public.is_blocked_pair(auth.uid(), author));`);
  await bare.exec(migration);
  const [{ ok }] = (await bare.query(`SELECT has_function_privilege('authenticated', 'public.is_blocked_pair(uuid,uuid)', 'EXECUTE') AS ok`)).rows;
  check('leaves the block check open if a policy depends on it', ok === true);
  await bare.close();
}

console.log('== rollback');
for (const env of ['production', 'staging']) {
  await db.exec(read(`rollbacks/${env}/${NAME}.down.sql`));
  check(`${env}: the helper can insert again, a poster still can't`, (await as('authenticated', HELPER, file('hunter'))) === null && (await as('authenticated', POSTER, file('poster'))) !== null);
  check(`${env}: what was never meant to be open stays closed`, /permission denied/.test((await as('anon', null, SEND)) ?? '') && /permission denied/.test((await as('authenticated', STRANGER, SEND)) ?? ''));
  await db.exec(migration);
}
check('...and it applies again afterwards', /row-level security/.test((await as('authenticated', HELPER, file('hunter'))) ?? ''));

await db.close();
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
