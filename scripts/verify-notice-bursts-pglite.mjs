/* scripts/verify-notice-bursts-pglite.mjs
 *
 * Replays message bursts through supabase/migrations/20261227000000_one_notice_per_burst.sql
 * (#1192) on an in-process PostgreSQL (PGlite) and counts the pushes a person
 * would get. The message trigger, the bundling, the dispatch trigger and the
 * drain are the shipped SQL; pg_net is a stand-in that records each call, and
 * the worker is a stand-in that marks the row sent as process-notification does.
 *
 * Runs first on the previous definitions (the rollback) to show the defect,
 * then on the migration.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-notice-bursts-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (f) => fs.readFileSync(`${REPO}/supabase/${f}`, 'utf8').replace(/\r/g, '');

const MIGRATION = read('migrations/20261227000000_one_notice_per_burst.sql');
const ROLLBACK = read('rollbacks/production/20261227000000_one_notice_per_burst.down.sql');

/** The newest migration that defines a function, and that definition. */
function shipped(name) {
  const files = fs.readdirSync(`${REPO}/supabase/migrations`).filter((f) => /^\d{14}_.*\.sql$/.test(f)).sort().reverse();
  for (const file of files) {
    const sql = read(`migrations/${file}`);
    const at = sql.search(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\s*\\(`, 'i'));
    if (at < 0) continue;
    const tag = sql.slice(at).match(/AS\s+(\$[a-z_]*\$)/i)[1];
    const open = sql.indexOf(tag, at);
    const close = sql.indexOf(tag, open + tag.length);
    return `${sql.slice(at, close + tag.length)}${/LANGUAGE/i.test(sql.slice(at, open)) ? '' : sql.slice(close + tag.length, sql.indexOf(';', close))};`;
  }
  throw new Error(`${name} not found in migrations`);
}

const POSTER = '00000000-0000-4000-8000-0000000000a1';
const HELPER = '00000000-0000-4000-8000-0000000000b1';
const CHAT = '00000000-0000-4000-8000-000000000001';
const CHAT2 = '00000000-0000-4000-8000-000000000002';

const BASE = `
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;

-- A clock the test moves: the functions under test read now(), which is fixed
-- inside a transaction, so time is moved by shifting every row back instead.
CREATE SCHEMA vault;
CREATE TABLE vault.decrypted_secrets (name text PRIMARY KEY, decrypted_secret text);
INSERT INTO vault.decrypted_secrets VALUES ('SUPABASE_URL', 'https://ref.supabase.co'), ('SUPABASE_SERVICE_ROLE_KEY', 'test-only');
CREATE SCHEMA net;
CREATE TABLE net.calls (id bigserial PRIMARY KEY, outbox_id uuid);
CREATE FUNCTION net.http_post(url text, body jsonb DEFAULT '{}', params jsonb DEFAULT '{}', headers jsonb DEFAULT '{}', timeout_milliseconds int DEFAULT 5000)
RETURNS bigint LANGUAGE sql AS $$ INSERT INTO net.calls (outbox_id) VALUES ((body->>'id')::uuid) RETURNING id $$;
CREATE TABLE public.ops_http_requests (request_id bigint, caller text, target text);
CREATE FUNCTION public.fn_reconcile_admin_alert_emails() RETURNS void LANGUAGE sql AS 'SELECT NULL::void';
CREATE FUNCTION public.get_username(p uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'sam'::text $$;

CREATE TYPE public.message_type AS ENUM ('text', 'image', 'file', 'system');
CREATE TABLE public.conversations (id uuid PRIMARY KEY, bounty_id uuid);
CREATE TABLE public.conversation_participants (conversation_id uuid, user_id uuid);
CREATE TABLE public.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid, sender_id uuid, text text, media_url text,
  message_type public.message_type NOT NULL DEFAULT 'text', created_at timestamptz DEFAULT now());
CREATE TABLE public.notifications_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz DEFAULT now(), scheduled_at timestamptz,
  status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0, last_error text, bounty_id text,
  recipients jsonb, title text, body text, data jsonb, updated_at timestamptz DEFAULT now(),
  bundle_key text, count integer DEFAULT 1, delivery_errors jsonb, stripe_payment_intent_id text);
CREATE TABLE public.job_health_expectations (job_name text PRIMARY KEY, max_silence interval, probe_sql text, description text);
INSERT INTO public.job_health_expectations VALUES ('drain-notifications-outbox', '15 minutes', NULL, '');
INSERT INTO public.conversations VALUES ('${CHAT}', NULL), ('${CHAT2}', NULL);
INSERT INTO public.conversation_participants VALUES
  ('${CHAT}', '${POSTER}'), ('${CHAT}', '${HELPER}'), ('${CHAT2}', '${POSTER}'), ('${CHAT2}', '${HELPER}');
`;

async function run(label, sql) {
  console.log(`\n${label}`);
  const db = await PGlite.create();
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok: !!ok });
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
  };
  const rows = async (text, params) => (await db.query(text, params)).rows;

  await db.exec(BASE);
  await db.exec(ROLLBACK);
  await db.exec(shipped('drain_notifications_outbox'));
  await db.exec(shipped('handle_new_message_notification'));
  await db.exec(`
    CREATE TRIGGER trg_new_message_notification AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.handle_new_message_notification();
    CREATE TRIGGER notifications_outbox_dispatch AFTER INSERT ON public.notifications_outbox FOR EACH ROW EXECUTE FUNCTION public.fn_dispatch_notification_outbox();`);
  if (sql) {
    await db.exec(sql);
    await db.exec(sql); // applying it twice changes nothing
  }

  /** What the worker sent, oldest first. Each call is one push. */
  let pushes = [];
  let handled = 0;
  async function worker() {
    for (const call of await rows('SELECT * FROM net.calls WHERE id > $1 ORDER BY id', [handled])) {
      handled = Number(call.id);
      const [row] = await rows(`UPDATE notifications_outbox SET status = 'sent' WHERE id = $1 AND status = 'pending' RETURNING *`, [call.outbox_id]);
      if (row) pushes.push({ body: row.body, count: row.count, at: clock });
    }
  }
  let clock = 0;
  /** Moves time on by s seconds, running the drain each minute as pg_cron does. */
  async function pass(s) {
    for (let i = 0; i < s; i++) {
      clock++;
      await db.exec(`UPDATE notifications_outbox SET created_at = created_at - interval '1 second', scheduled_at = scheduled_at - interval '1 second'`);
      if (clock % 60 === 0) {
        await db.exec('SELECT public.drain_notifications_outbox()');
        await worker();
      }
    }
  }
  const say = async (text, { chat = CHAT, from = HELPER, type = 'text' } = {}) => {
    await db.query('INSERT INTO messages (conversation_id, sender_id, text, message_type) VALUES ($1, $2, $3, $4::message_type)', [chat, from, text, type]);
    await worker();
  };
  const fresh = async () => {
    await pass(600);
    await db.exec('DELETE FROM notifications_outbox');
    pushes = [];
  };

  // ── five messages in a minute ──
  await say('Hi');
  check('the first message is pushed at once', pushes.length === 1 && pushes[0].body === 'Hi', pushes);
  for (const text of ['I can come today', 'At 4?', 'Or 5', 'Either is fine']) { await pass(8); await say(text); }
  await pass(180);
  check('burst: five messages in a minute are two pushes', pushes.length === 2, pushes);
  check('burst: the second has the newest words and says how many', pushes[1]?.body === 'Either is fine' && pushes[1]?.count === 4, pushes[1]);
  check('burst: nothing waits more than two minutes', (pushes[1]?.at ?? 999) <= 120, pushes[1]);

  // ── an ordinary conversation ──
  await fresh();
  await say('On my way');
  await pass(90);
  await say('I am outside');
  check('a message after a quiet minute goes out at once', pushes.length === 2 && pushes[1].body === 'I am outside', pushes);

  // ── a long burst keeps being told ──
  await fresh();
  for (let i = 0; i < 30; i++) { await say(`message ${i}`); await pass(10); }
  await pass(180);
  const five = pushes.length;
  check('burst: thirty messages over five minutes are at most two pushes a minute', five <= 12 && five >= 4, five);
  check('the last message of a long burst is told', pushes.at(-1)?.body === 'message 29', pushes.at(-1));
  check('no message is lost: every one is counted in some push', pushes.reduce((sum, p) => sum + p.count, 0) === 30, pushes.reduce((sum, p) => sum + p.count, 0));

  // ── kept apart ──
  await fresh();
  await say('About the fence');
  await say('About the gate', { chat: CHAT2 });
  await say('Reply', { from: POSTER });
  check('another chat, and the other person, are not held back by this one', pushes.length === 3, pushes);
  await say('Submitted the work for review.', { type: 'system' });
  await pass(180);
  check('an event card still sends no message push', pushes.length === 3, pushes);

  // ── a row that got stuck ──
  await fresh();
  await db.query(`INSERT INTO notifications_outbox (bundle_key, status, body, created_at, scheduled_at)
    VALUES ($1, 'pending', 'stuck', now() - interval '20 minutes', now() + interval '1 day')`, [`message:${CHAT}:${HELPER}:${POSTER}`]);
  await say('Are you there?');
  check('a stuck row does not swallow new messages', pushes.some((p) => p.body === 'Are you there?' && p.count === 1), pushes);

  // ── the health probe ──
  // Stale once the time it answers is over 15 minutes ago.
  const probeMinutes = async () => {
    const [{ probe_sql }] = await rows(`SELECT probe_sql FROM job_health_expectations WHERE job_name = 'drain-notifications-outbox'`);
    const [{ minutes }] = await rows(`SELECT extract(epoch FROM now() - (${probe_sql})) / 60 AS minutes`);
    return Number(minutes);
  };
  const waitingRow = (due) => db.query(`INSERT INTO notifications_outbox (status, created_at, scheduled_at, data)
    VALUES ('pending', now() - interval '25 minutes', now() + interval '1 day', jsonb_build_object('notBefore', now() + $1::interval))`, [due]);
  await fresh();
  await waitingRow('5 minutes');
  check('burst: an email waiting for its time does not page anyone', (await probeMinutes()) < 15, await probeMinutes());
  await fresh();
  await waitingRow('-20 minutes');
  check('an email that is 20 minutes overdue does', (await probeMinutes()) >= 15, await probeMinutes());
  await fresh();
  await db.exec(`INSERT INTO notifications_outbox (status, created_at) VALUES ('pending', now() - interval '20 minutes')`);
  check('so does an ordinary row stuck for 20 minutes', (await probeMinutes()) >= 15, await probeMinutes());

  if (sql) {
    const open = await rows(`SELECT proname FROM pg_proc WHERE proname IN ('enqueue_bundled_notification', 'fn_dispatch_notification_outbox')
      AND (has_function_privilege('authenticated', oid, 'EXECUTE') OR has_function_privilege('anon', oid, 'EXECUTE'))`);
    check('no client can queue a notice', open.length === 0, open);
  }
  await db.close();
  return results;
}

const old = await run('before', null);
const now = await run('after', MIGRATION);

const isDefect = (r) => r.name.startsWith('burst:');
const reproduced = old.filter(isDefect).some((r) => !r.ok);
const unchanged = old.filter((r) => !isDefect(r)).every((r) => r.ok);
const passed = now.every((r) => r.ok);
console.log(`\nbefore: the defect ${reproduced ? 'reproduces' : 'DOES NOT REPRODUCE'}; everything else ${unchanged ? 'passes' : 'FAILS'}`);
console.log(`after: ${now.filter((r) => r.ok).length}/${now.length} pass`);
process.exit(reproduced && unchanged && passed ? 0 : 1);
