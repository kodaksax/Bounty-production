/* scripts/verify-read-chat-clears-notices-pglite.mjs
 *
 * Runs supabase/migrations/20261216180000_reading_a_chat_clears_it.sql (#1193)
 * on an in-process PostgreSQL (PGlite) and checks what a person sees:
 *
 *  - reading a chat clears that chat's "Message from ..." notices, and only those
 *  - the server stamps when it was read, so a phone with a wrong clock neither
 *    leaves the message it just showed unread nor hides the ones after it
 *  - the first message from someone counts as unread before the chat is opened
 *
 * Each check runs first on the previous definitions (the rollback) to show the
 * defect is real, then on the migration.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-read-chat-clears-notices-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/20261216180000_reading_a_chat_clears_it.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/20261216180000_reading_a_chat_clears_it.down.sql`, 'utf8');

const POSTER = '00000000-0000-4000-8000-0000000000a1';
const HELPER = '00000000-0000-4000-8000-0000000000b1';
const OTHER = '00000000-0000-4000-8000-0000000000c1';
const CHAT = '00000000-0000-4000-8000-000000000001'; // poster + helper, opened before
const CHAT2 = '00000000-0000-4000-8000-000000000002'; // poster + other
const FRESH = '00000000-0000-4000-8000-000000000003'; // poster + helper, never opened

const BASE = `
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

CREATE TYPE public.message_type AS ENUM ('text', 'image', 'file', 'system');
CREATE TABLE public.conversation_participants (
  conversation_id uuid NOT NULL, user_id uuid NOT NULL,
  last_read_at timestamptz, deleted_at timestamptz, PRIMARY KEY (conversation_id, user_id));
CREATE TABLE public.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid NOT NULL, sender_id uuid NOT NULL,
  text text, media_url text, attachment_url text, message_type public.message_type NOT NULL DEFAULT 'text',
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, type text NOT NULL, data jsonb,
  read boolean DEFAULT false, archived boolean DEFAULT false, created_at timestamptz DEFAULT now());

-- The live rules: each person reads and updates only their own rows, and on
-- conversation_participants only the column that says what they have read.
ALTER TABLE public.conversation_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_own ON public.conversation_participants FOR SELECT USING (user_id = auth.uid());
CREATE POLICY p_upd ON public.conversation_participants FOR UPDATE USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY n_own ON public.notifications FOR SELECT USING (user_id = auth.uid());
CREATE POLICY m_all ON public.messages FOR SELECT USING (conversation_id IN (SELECT conversation_id FROM public.conversation_participants WHERE user_id = auth.uid()));
GRANT SELECT ON public.conversation_participants, public.messages, public.notifications TO authenticated;
GRANT UPDATE (last_read_at, deleted_at) ON public.conversation_participants TO authenticated;

INSERT INTO public.conversation_participants (conversation_id, user_id, last_read_at) VALUES
  ('${CHAT}', '${POSTER}', now() - interval '1 day'), ('${CHAT}', '${HELPER}', NULL),
  ('${CHAT2}', '${POSTER}', now() - interval '1 day'), ('${CHAT2}', '${OTHER}', NULL),
  ('${FRESH}', '${POSTER}', NULL), ('${FRESH}', '${HELPER}', NULL);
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
  /** Run as a signed-in person, through the same grants and policies the app has. */
  const as = async (userId, text, params) => {
    await db.exec(`SET request.jwt.claim.sub = '${userId}'; SET ROLE authenticated;`);
    try { return (await db.query(text, params)).rows; } finally { await db.exec('RESET ROLE;'); }
  };
  const say = (chat, from, text, type = 'text', at = null) =>
    db.query(`INSERT INTO messages (conversation_id, sender_id, text, message_type, created_at) VALUES ($1, $2, $3, $4::message_type, COALESCE($5::timestamptz, clock_timestamp()))`, [chat, from, text, type, at]);
  const notice = (userId, type, data) =>
    db.query(`INSERT INTO notifications (user_id, type, data) VALUES ($1, $2, $3)`, [userId, type, data]);
  /** What the app sends: its own clock's idea of now. */
  const readChat = (userId, chat, clock = new Date().toISOString()) =>
    as(userId, `UPDATE conversation_participants SET last_read_at = $3 WHERE conversation_id = $1 AND user_id = $2`, [chat, userId, clock]);
  const unreadNotices = async (userId, type) =>
    (await rows(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND type = $2 AND read = false`, [userId, type]))[0].n;
  const unreadIn = async (userId, chat) =>
    Number((await as(userId, `SELECT unread_count FROM get_conversation_summaries() WHERE conversation_id = $1`, [chat]))[0]?.unread_count);

  await db.exec(BASE);
  await db.exec(ROLLBACK); // the previous definitions
  if (sql) {
    await db.exec(sql);
    await db.exec(sql); // applying it twice changes nothing
  }

  // ── the bell ──
  await say(CHAT, HELPER, 'I can come at 4');
  await notice(POSTER, 'message', { type: 'message', conversationId: CHAT, conversation_id: CHAT });
  await notice(POSTER, 'message', { type: 'message', conversation_id: CHAT }); // an older row, one spelling only
  await notice(POSTER, 'message', { type: 'message', conversationId: CHAT2 });
  await notice(POSTER, 'application', { type: 'application', conversationId: CHAT });
  await notice(HELPER, 'message', { type: 'message', conversationId: CHAT });

  await readChat(POSTER, CHAT);
  check('bell: reading a chat clears its message notices, however they are spelled',
    (await rows(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND type = 'message' AND read = false AND COALESCE(data->>'conversationId', data->>'conversation_id') = $2`, [POSTER, CHAT]))[0].n === 0);
  check('only that chat: another chat keeps its notice',
    (await rows(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND type = 'message' AND read = false AND data->>'conversationId' = $2`, [POSTER, CHAT2]))[0].n === 1);
  check('only messages: an application notice stays', (await unreadNotices(POSTER, 'application')) === 1);
  check('only theirs: the other person keeps their own notice', (await unreadNotices(HELPER, 'message')) === 1);

  // ── whose clock ──
  const slow = new Date(Date.now() - 5 * 60_000).toISOString();
  await say(CHAT, HELPER, 'On my way');
  await readChat(POSTER, CHAT, slow);
  check('clock: a phone five minutes slow still has the message it showed marked read', (await unreadIn(POSTER, CHAT)) === 0, await unreadIn(POSTER, CHAT));

  const fast = new Date(Date.now() + 10 * 60_000).toISOString();
  await readChat(POSTER, CHAT, fast);
  await new Promise((r) => setTimeout(r, 5));
  await say(CHAT, HELPER, 'I am outside');
  check('clock: a phone ten minutes fast still gets the next message as unread', (await unreadIn(POSTER, CHAT)) === 1, await unreadIn(POSTER, CHAT));

  // ── the first message ──
  check('a chat with no messages is not unread', (await unreadIn(POSTER, FRESH)) === 0);
  await say(FRESH, HELPER, 'Applied to this bounty.', 'system');
  check('an event card alone is not an unread message', (await unreadIn(POSTER, FRESH)) === 0);
  await say(FRESH, HELPER, 'Old hello', 'text', '2026-11-01T00:00:00Z');
  check('a message from before this shipped does not light up', (await unreadIn(POSTER, FRESH)) === 0);
  await say(FRESH, HELPER, 'Hi, I can do this today');
  check('first: the first message counts before the chat is ever opened', (await unreadIn(POSTER, FRESH)) === 1, await unreadIn(POSTER, FRESH));
  await say(FRESH, HELPER, '', 'image');
  check('first: a photo counts too', (await unreadIn(POSTER, FRESH)) === 2, await unreadIn(POSTER, FRESH));
  check('a person is never told their own message is unread', (await unreadIn(HELPER, FRESH)) === 0);
  await say(FRESH, POSTER, 'Great, come at 5');
  check('answering it counts as having read it', (await unreadIn(POSTER, FRESH)) === 0, await unreadIn(POSTER, FRESH));
  await readChat(HELPER, FRESH);
  check('an opened chat counts as before', (await unreadIn(HELPER, FRESH)) === 0);

  // ── nothing else moved ──
  await as(POSTER, `UPDATE conversation_participants SET deleted_at = now() WHERE conversation_id = $1 AND user_id = $2`, [CHAT2, POSTER]);
  check('removing a chat from the inbox is not reading it', (await rows(`SELECT last_read_at < now() - interval '23 hours' AS old FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2`, [CHAT2, POSTER]))[0].old === true);
  const readAt = async () => (await rows(`SELECT last_read_at::text AS at FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2`, [CHAT, POSTER]))[0].at;
  const before = await readAt();
  await as(OTHER, `UPDATE conversation_participants SET last_read_at = now() WHERE conversation_id = $1`, [CHAT]);
  check('a stranger cannot mark a chat read for someone else', (await readAt()) === before);

  await db.exec(`ALTER TABLE notifications RENAME TO notifications_gone`);
  let failed = null;
  await readChat(POSTER, CHAT).catch((e) => { failed = e.message; });
  check('reading still works if the bell cannot be updated', failed === null && (await unreadIn(POSTER, CHAT)) === 0, failed);

  if (sql) {
    const open = await rows(`SELECT proname FROM pg_proc WHERE proname IN ('fn_stamp_conversation_read', 'fn_clear_read_chat_notifications')
      AND (has_function_privilege('authenticated', oid, 'EXECUTE') OR has_function_privilege('anon', oid, 'EXECUTE'))`);
    check('no client can call the trigger functions', open.length === 0, open);
    const anon = await rows(`SELECT has_function_privilege('anon', 'public.get_conversation_summaries()', 'EXECUTE') AS a`);
    check('signed-out callers still cannot read summaries', anon[0].a === false);
  }
  await db.close();
  return results;
}

const old = await run('before', null);
const now = await run('after', MIGRATION);

const DEFECTS = ['bell:', 'clock:', 'first:'];
const isDefect = (r) => DEFECTS.some((d) => r.name.startsWith(d));
const reproduced = old.filter(isDefect).filter((r) => !r.ok).length;
const unchanged = old.filter((r) => !isDefect(r)).every((r) => r.ok);
const passed = now.every((r) => r.ok);
console.log(`\nbefore: ${reproduced} of ${old.filter(isDefect).length} defect checks fail; everything else ${unchanged ? 'passes' : 'FAILS'}`);
console.log(`after: ${now.filter((r) => r.ok).length}/${now.length} pass`);
process.exit(reproduced === old.filter(isDefect).length && unchanged && passed ? 0 : 1);
