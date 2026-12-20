#!/usr/bin/env node
/* scripts/verify-media-and-conversation-access-pglite.mjs
 *
 * Behaviour checks, on an in-process PostgreSQL (PGlite), for
 *   20261216100000_attachment_buckets_uploader_only_listing.sql   (#1161)
 *   20261216100100_conversation_access_server_only.sql            (#1162)
 *
 * Builds the policies, grants and helper functions as they were live before
 * the change, shows each way in working on the old ones, applies the
 * migrations (twice, for idempotency) and checks that every way in is closed
 * while everything the app does still works. Each check runs as one of four
 * callers: signed out, an unrelated signed-in person, a person in the
 * conversation, an admin. The last section runs the rollbacks.
 *
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-media-and-conversation-access-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8').replace(/\r\n/g, '\n');

const STORAGE = '20261216100000_attachment_buckets_uploader_only_listing';
const MESSAGING = '20261216100100_conversation_access_server_only';
const storageSql = read(`supabase/migrations/${STORAGE}.sql`);
const messagingSql = read(`supabase/migrations/${MESSAGING}.sql`);
const rollback = (env, name) => read(`supabase/rollbacks/${env}/${name}.down.sql`);
// The DM function exactly as the repo defines it, to prove threads can still be
// started once clients lose the table privileges.
const dmRpc = read('supabase/migrations/20261128120000_dm_rpc_job_thread.sql')
  .match(/CREATE OR REPLACE FUNCTION public\.rpc_get_or_create_dm_conversation[\s\S]*?\n\$\$;/)[0];

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const [POSTER, HELPER, OUTSIDER, ADMIN, OLD_ADMIN, BLOCKED] = [1, 2, 3, 4, 5, 6].map(id);
const PRIVATE_THREAD = id(101);
const OUTSIDER_THREAD = id(102);

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n       got ${JSON.stringify(detail)}`}`);
};

/** Runs one statement as a caller, always returning to the superuser. */
async function as(db, uid, sql) {
  const role = uid === null ? 'anon' : 'authenticated';
  await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '${uid ?? ''}', false); SET ROLE ${role};`);
  try {
    const r = await db.query(sql);
    return { rows: r.rows, count: r.affectedRows ?? 0 };
  } catch (e) {
    return { rows: [], count: 0, error: e.message };
  } finally {
    await db.exec('RESET ROLE;');
  }
}
const refused = (r) => Boolean(r.error) && /permission denied|row-level security/.test(r.error);

const BASE = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth; CREATE SCHEMA storage;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  GRANT USAGE ON SCHEMA auth, storage, public TO anon, authenticated;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated;
  CREATE TABLE public.profiles (id uuid PRIMARY KEY, username text, role text DEFAULT 'user', account_status text DEFAULT 'active');
  INSERT INTO public.profiles (id, username, role) VALUES
    ('${POSTER}', 'poster', 'user'), ('${HELPER}', 'helper', 'user'), ('${OUTSIDER}', 'outsider', 'user'),
    ('${ADMIN}', 'admin', 'admin'), ('${OLD_ADMIN}', 'old admin', 'admin'), ('${BLOCKED}', 'blocked', 'user');
  ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
  CREATE POLICY own ON public.profiles FOR SELECT TO authenticated USING (id = auth.uid());
  GRANT SELECT ON public.profiles TO authenticated;
  -- Stands in for is_admin(): the live auth.users record decides, so OLD_ADMIN,
  -- whose role was revoked there, is not an admin even though profiles.role says so.
  CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS
    $$ SELECT auth.uid() = '${ADMIN}'::uuid $$;
  REVOKE EXECUTE ON FUNCTION public.is_admin() FROM PUBLIC; GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
`;

// ── Storage ────────────────────────────────────────────────────────────────

/** storage.* as live before the change; the two environments differ in names and buckets. */
function storageBefore(env) {
  const suffix = env === 'staging' ? ' dbz0r2_0' : '';
  return `
  CREATE TABLE storage.buckets (id text PRIMARY KEY, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  INSERT INTO storage.buckets VALUES
    ('bounty-attachments', true, NULL, NULL), ('profiles', true, NULL, NULL), ('feedback-screenshots', false, NULL, NULL)
    ${env === 'production' ? ", ('attachments', true, NULL, ARRAY['image/png'])" : ''};
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid, UNIQUE (bucket_id, name));
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT ALL ON storage.objects TO anon, authenticated;
  CREATE POLICY "Anyone can read bounty attachments${suffix}" ON storage.objects FOR SELECT TO public USING (bucket_id = 'bounty-attachments');
  ${env === 'staging'
    ? `CREATE POLICY "Users can delete their own bounty attachments dbz0r2_1" ON storage.objects FOR SELECT TO authenticated
         USING (bucket_id = 'bounty-attachments' AND (SELECT auth.uid()) = owner);`
    : `CREATE POLICY "Users can read attachments" ON storage.objects FOR SELECT TO authenticated USING (bucket_id = 'attachments');
       CREATE POLICY "Users can upload attachments" ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = 'attachments');`}
  CREATE POLICY "Authenticated users can upload bounty attachments${suffix}" ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = 'bounty-attachments');
  CREATE POLICY "Users can delete their own bounty attachments${suffix}" ON storage.objects FOR DELETE TO authenticated
    USING (bucket_id = 'bounty-attachments' AND (SELECT auth.uid()) = owner);
  CREATE POLICY "Anyone can view profile images" ON storage.objects FOR SELECT TO public USING (bucket_id = 'profiles');
  CREATE POLICY "Admins can read all feedback screenshots" ON storage.objects FOR SELECT TO authenticated
    USING (bucket_id = 'feedback-screenshots' AND EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));
  INSERT INTO storage.objects (bucket_id, name, owner) VALUES
    ('bounty-attachments', 'messages/photo.jpg', '${POSTER}'),
    ('bounty-attachments', 'disputes/9/evidence.jpg', '${HELPER}'),
    ('bounty-attachments', 'bounties/${id(50)}/proofs/kitchen.jpg', '${HELPER}'),
    ('attachments', 'uploads/receipt.pdf', '${HELPER}'),
    ('profiles', 'avatars/a.jpg', '${POSTER}'),
    ('feedback-screenshots', '${POSTER}/screen.png', '${POSTER}');
  `;
}

const ATTACHMENTS = `SELECT name FROM storage.objects WHERE bucket_id IN ('bounty-attachments', 'attachments') ORDER BY name`;
const names = (r) => r.rows.map((x) => x.name);

for (const env of ['production', 'staging']) {
  console.log(`\n== storage (${env} policy names)`);
  const db = await PGlite.create();
  await db.exec(BASE + storageBefore(env));

  check('before: signed out, every attachment name can be listed', names(await as(db, null, ATTACHMENTS)).length === 3);
  check('before: a revoked admin can still read feedback screenshots',
    (await as(db, OLD_ADMIN, `SELECT 1 FROM storage.objects WHERE bucket_id = 'feedback-screenshots'`)).rows.length === 1);

  await db.exec(storageSql);
  await db.exec(storageSql);

  check('signed out: no attachment names', names(await as(db, null, ATTACHMENTS)).length === 0);
  check('unrelated person: no attachment names', names(await as(db, OUTSIDER, ATTACHMENTS)).length === 0);
  check('the poster on the job: still only their own upload', JSON.stringify(names(await as(db, POSTER, ATTACHMENTS))) === JSON.stringify(['messages/photo.jpg']));
  check('uploader: their own uploads in both buckets', names(await as(db, HELPER, ATTACHMENTS)).length === 3);

  const upload = await as(db, OUTSIDER,
    `INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('bounty-attachments', 'messages/new.jpg', '${OUTSIDER}')
       ON CONFLICT (bucket_id, name) DO UPDATE SET name = excluded.name RETURNING name`);
  check('uploading with upsert still works (it needs to read the new row back)', upload.rows.length === 1, upload.error);
  check('taking back your own upload still works',
    (await as(db, OUTSIDER, `DELETE FROM storage.objects WHERE name = 'messages/new.jpg' RETURNING name`)).rows.length === 1);
  check("nobody can remove someone else's file",
    (await as(db, OUTSIDER, `DELETE FROM storage.objects WHERE name = 'messages/photo.jpg' RETURNING name`)).rows.length === 0);

  check('profile pictures are untouched', (await as(db, null, `SELECT 1 FROM storage.objects WHERE bucket_id = 'profiles'`)).rows.length === 1);
  check('an admin still reads feedback screenshots',
    (await as(db, ADMIN, `SELECT 1 FROM storage.objects WHERE bucket_id = 'feedback-screenshots'`)).rows.length === 1);
  check('a revoked admin no longer does',
    (await as(db, OLD_ADMIN, `SELECT 1 FROM storage.objects WHERE bucket_id = 'feedback-screenshots'`)).rows.length === 0);

  const mimes = Object.fromEntries((await db.query(`SELECT id, allowed_mime_types AS m FROM storage.buckets`)).rows.map((r) => [r.id, r.m]));
  check('file types: photos, video and documents accepted', ['image/heic', 'video/*', 'application/pdf'].every((t) => mimes['bounty-attachments'].includes(t)));
  check('file types: web pages and SVG are not', !mimes['bounty-attachments'].some((t) => /html|svg|javascript|^image\/\*$|^text\/\*$|^application\/\*$/.test(t)));
  check('file types: other buckets are untouched', mimes.profiles === null);
  if (env === 'production') check('file types: a list somebody already set is kept', JSON.stringify(mimes.attachments) === JSON.stringify(['image/png']));

  await db.exec(rollback(env, STORAGE));
  check('rollback: restores the previous policies',
    names(await as(db, null, ATTACHMENTS)).length === 3
      && (await db.query(`SELECT allowed_mime_types AS m FROM storage.buckets WHERE id = 'bounty-attachments'`)).rows[0].m === null);
  await db.close();
}

{
  console.log('\n== storage (environments that drifted further)');
  const shared = await PGlite.create();
  await shared.exec(BASE + storageBefore('production'));
  await shared.exec(`CREATE POLICY "Read two buckets" ON storage.objects FOR SELECT TO public USING (bucket_id = ANY (ARRAY['attachments', 'profiles']))`);
  const spans = await shared.exec(storageSql).then(() => null, (e) => e.message);
  await shared.exec('ROLLBACK').catch(() => {});
  check('stops when a policy also covers another bucket, naming both', /Read two buckets/.test(spans ?? '') && /profiles/.test(spans ?? ''), spans);
  const unchanged = names(await as(shared, null, ATTACHMENTS));
  check('...and changes nothing', unchanged.length === 4, unchanged);
  await shared.close();

  const open = await PGlite.create();
  await open.exec(BASE + storageBefore('production'));
  await open.exec(`CREATE POLICY "Read everything" ON storage.objects FOR SELECT TO authenticated USING (true)`);
  const all = await open.exec(storageSql).then(() => null, (e) => e.message);
  check('refuses to finish when a policy with no bucket condition would still list them', /still readable/.test(all ?? ''), all);
  await open.close();
}

// ── Conversations ──────────────────────────────────────────────────────────

const MESSAGING_BEFORE = `
  CREATE TYPE public.message_type AS ENUM ('text', 'image', 'file', 'system');
  CREATE TABLE public.blocked_users (blocker_id uuid, blocked_id uuid);
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, poster_id uuid, user_id uuid, accepted_by uuid);
  CREATE TABLE public.bounty_requests (bounty_id uuid, hunter_id uuid);
  CREATE TABLE public.conversations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), is_group boolean NOT NULL DEFAULT false, bounty_id uuid, created_by uuid, name text,
    last_message text, last_message_at timestamp, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.conversation_participants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid NOT NULL REFERENCES public.conversations(id), user_id uuid NOT NULL,
    deleted_at timestamptz, last_read_at timestamptz, muted boolean NOT NULL DEFAULT false, left_at timestamp, updated_at timestamp,
    UNIQUE (conversation_id, user_id));
  CREATE TABLE public.messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid NOT NULL REFERENCES public.conversations(id), sender_id uuid NOT NULL,
    text text NOT NULL, media_url text, message_type public.message_type NOT NULL DEFAULT 'text', created_at timestamptz NOT NULL DEFAULT now());
  ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.conversation_participants ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.conversations, public.conversation_participants, public.messages TO anon;
  GRANT ALL ON public.conversations, public.conversation_participants, public.messages TO authenticated;

  CREATE FUNCTION public.my_conversation_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
    $$ SELECT cp.conversation_id FROM public.conversation_participants cp WHERE cp.user_id = (SELECT auth.uid()) AND cp.deleted_at IS NULL $$;
  CREATE FUNCTION public.is_conversation_creator(p uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = public AS
    $$ SELECT EXISTS (SELECT 1 FROM conversations WHERE id = p AND created_by = auth.uid()) $$;
  CREATE FUNCTION public.is_user_participant(p uuid, u uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = public AS
    $$ SELECT EXISTS (SELECT 1 FROM conversation_participants WHERE conversation_id = p AND user_id = u AND deleted_at IS NULL) $$;
  CREATE FUNCTION public.is_blocked_pair(a uuid, b uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
    $$ SELECT EXISTS (SELECT 1 FROM blocked_users WHERE (blocker_id = a AND blocked_id = b) OR (blocker_id = b AND blocked_id = a)) $$;
  CREATE FUNCTION public.is_account_active(u uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
  CREATE FUNCTION public.assert_account_active(u uuid) RETURNS void LANGUAGE sql STABLE AS $$ SELECT $$;
  CREATE FUNCTION public.fn_bounty_thread_id(a uuid, b uuid) RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
  ${dmRpc}
  -- The only writer that runs as the caller.
  CREATE FUNCTION public.update_conversation_on_message() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS
    $$ BEGIN UPDATE public.conversations SET updated_at = NEW.created_at WHERE id = NEW.conversation_id; RETURN NEW; END; $$;
  CREATE TRIGGER update_conversation_on_message_insert AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.update_conversation_on_message();

  CREATE POLICY "Participants and owners can add conversation participants" ON public.conversation_participants FOR INSERT
    WITH CHECK ((user_id = auth.uid() OR is_conversation_creator(conversation_id) OR is_user_participant(conversation_id, auth.uid()))
      AND NOT is_blocked_pair(auth.uid(), user_id) AND is_account_active(auth.uid()));
  CREATE POLICY "Users can view conversation participants" ON public.conversation_participants FOR SELECT USING (conversation_id IN (SELECT my_conversation_ids()));
  CREATE POLICY "conv_participants_select_self" ON public.conversation_participants FOR SELECT USING (user_id = (SELECT auth.uid()));
  CREATE POLICY "Users can update their own participant record" ON public.conversation_participants FOR UPDATE USING (user_id = (SELECT auth.uid()));
  CREATE POLICY "Users can create conversations" ON public.conversations FOR INSERT WITH CHECK (true);
  CREATE POLICY "conversations_select_if_participant" ON public.conversations FOR SELECT USING (id IN (SELECT my_conversation_ids()));
  CREATE POLICY "Participants can update conversations" ON public.conversations FOR UPDATE USING (id IN (SELECT my_conversation_ids()));
  CREATE POLICY "Users can view messages in their conversations" ON public.messages FOR SELECT USING (conversation_id IN (SELECT my_conversation_ids()));
  CREATE POLICY "Users can send messages in their conversations" ON public.messages FOR INSERT
    WITH CHECK (conversation_id IN (SELECT my_conversation_ids()) AND sender_id = (SELECT auth.uid()));
  CREATE POLICY "Users can update their own messages" ON public.messages FOR UPDATE USING (sender_id = (SELECT auth.uid()));
  CREATE POLICY "Users can delete their own messages" ON public.messages FOR DELETE USING (sender_id = (SELECT auth.uid()));

  INSERT INTO public.blocked_users VALUES ('${POSTER}', '${BLOCKED}');
  INSERT INTO public.conversations (id, created_by) VALUES ('${PRIVATE_THREAD}', '${POSTER}'), ('${OUTSIDER_THREAD}', '${OUTSIDER}');
  INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES
    ('${PRIVATE_THREAD}', '${POSTER}'), ('${PRIVATE_THREAD}', '${HELPER}'), ('${OUTSIDER_THREAD}', '${OUTSIDER}'), ('${OUTSIDER_THREAD}', '${HELPER}');
  INSERT INTO public.messages (conversation_id, sender_id, text) VALUES
    ('${PRIVATE_THREAD}', '${POSTER}', 'The gate code is 4417'), ('${OUTSIDER_THREAD}', '${OUTSIDER}', 'hello');
`;

const readsPrivateThread = async (db, uid) =>
  (await as(db, uid, `SELECT text FROM public.messages WHERE conversation_id = '${PRIVATE_THREAD}'`)).rows.length > 0;

const WAYS_IN = [
  ['adding yourself to a thread', OUTSIDER,
    `INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ('${PRIVATE_THREAD}', '${OUTSIDER}')`],
  ['a blocked person adding themselves back', BLOCKED,
    `INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ('${PRIVATE_THREAD}', '${BLOCKED}')`],
  ['moving your own membership row to another thread', OUTSIDER,
    `UPDATE public.conversation_participants SET conversation_id = '${PRIVATE_THREAD}' WHERE user_id = '${OUTSIDER}'`],
];

async function freshMessaging() {
  const db = await PGlite.create();
  await db.exec(BASE + MESSAGING_BEFORE);
  return db;
}

console.log('\n== conversations, before');
for (const [name, who, sql] of WAYS_IN) {
  const db = await freshMessaging();
  const r = await as(db, who, sql);
  check(`before: ${name} works, and shows the thread's messages`, !r.error && (await readsPrivateThread(db, who)), r.error);
  await db.close();
}
{
  const db = await freshMessaging();
  const moved = await as(db, OUTSIDER, `UPDATE public.messages SET conversation_id = '${PRIVATE_THREAD}' WHERE sender_id = '${OUTSIDER}'`);
  const inThread = (await as(db, HELPER, `SELECT 1 FROM public.messages WHERE conversation_id = '${PRIVATE_THREAD}' AND sender_id = '${OUTSIDER}'`)).rows.length;
  // Already closed: an UPDATE that reads a column also needs the new row to
  // pass the SELECT policy, and the mover can't read the other thread.
  check('before: moving your own message into another thread was already refused', refused(moved) && inThread === 0, moved);
  const edited = await as(db, POSTER, `UPDATE public.messages SET text = 'changed' WHERE sender_id = '${POSTER}'`);
  check('before: a sent message could be rewritten', !edited.error && edited.count === 1, edited);
  await db.close();
}

console.log('\n== conversations, after');
{
  const db = await freshMessaging();
  await db.exec(messagingSql);
  await db.exec(messagingSql);

  for (const [name, who, sql] of WAYS_IN) {
    const r = await as(db, who, sql);
    check(`refused: ${name}`, refused(r) && !(await readsPrivateThread(db, who)), r);
  }
  const ways = [
    ['moving your own message into another thread', OUTSIDER, `UPDATE public.messages SET conversation_id = '${PRIVATE_THREAD}' WHERE sender_id = '${OUTSIDER}'`],
    ['rewriting a message after it was sent', POSTER, `UPDATE public.messages SET text = 'changed' WHERE sender_id = '${POSTER}'`],
    ['a participant adding a third person', HELPER, `INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ('${PRIVATE_THREAD}', '${OUTSIDER}')`],
    ['the creator adding a third person', POSTER, `INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ('${PRIVATE_THREAD}', '${OUTSIDER}')`],
    ['removing the other person', POSTER, `DELETE FROM public.conversation_participants WHERE conversation_id = '${PRIVATE_THREAD}'`],
    ['a participant taking over a conversation', HELPER, `UPDATE public.conversations SET created_by = '${HELPER}' WHERE id = '${PRIVATE_THREAD}'`],
    ['a participant pointing a conversation at another job', HELPER, `UPDATE public.conversations SET bounty_id = '${id(50)}' WHERE id = '${PRIVATE_THREAD}'`],
    ['creating a conversation row directly', OUTSIDER, `INSERT INTO public.conversations (created_by) VALUES ('${OUTSIDER}')`],
    ['signed out: creating a conversation', null, `INSERT INTO public.conversations (created_by) VALUES (NULL)`],
    ['signed out: joining a thread', null, `INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ('${PRIVATE_THREAD}', '${OUTSIDER}')`],
    ['signed out: sending', null, `INSERT INTO public.messages (conversation_id, sender_id, text) VALUES ('${PRIVATE_THREAD}', '${POSTER}', 'x')`],
  ];
  for (const [name, who, sql] of ways) check(`refused: ${name}`, refused(await as(db, who, sql)), await as(db, who, sql));

  const outsiderSend = await as(db, OUTSIDER, `INSERT INTO public.messages (conversation_id, sender_id, text) VALUES ('${PRIVATE_THREAD}', '${OUTSIDER}', 'x')`);
  check('refused: an unrelated person sending into the thread', refused(outsiderSend), outsiderSend);
  check('signed out: reads nothing, without an error', (await as(db, null, 'SELECT * FROM public.messages')).error === undefined
    && (await as(db, null, 'SELECT * FROM public.messages')).rows.length === 0);
  check('an unrelated person reads nothing', !(await readsPrivateThread(db, OUTSIDER)));

  check('both people still read their thread', (await readsPrivateThread(db, POSTER)) && (await readsPrivateThread(db, HELPER)));
  const sent = await as(db, HELPER, `INSERT INTO public.messages (conversation_id, sender_id, text, created_at) VALUES ('${PRIVATE_THREAD}', '${HELPER}', 'on my way', '2031-01-01') RETURNING id`);
  check('sending still works', sent.rows.length === 1, sent.error);
  check('...and still moves the thread to the top of the list',
    (await db.query(`SELECT updated_at > '2030-12-31' AS ok FROM public.conversations WHERE id = '${PRIVATE_THREAD}'`)).rows[0].ok === true);
  const preview = await as(db, HELPER, `UPDATE public.conversations SET last_message = 'on my way', updated_at = now() WHERE id = '${PRIVATE_THREAD}' RETURNING id`);
  check('the app can still save the list preview (message-service.ts)', preview.rows.length === 1, preview.error);
  check("...but not on someone else's thread",
    (await as(db, OUTSIDER, `UPDATE public.conversations SET last_message = 'x' WHERE id = '${PRIVATE_THREAD}' RETURNING id`)).rows.length === 0);
  const readReceipt = await as(db, HELPER, `UPDATE public.conversation_participants SET last_read_at = now() WHERE conversation_id = '${PRIVATE_THREAD}' AND user_id = '${HELPER}' RETURNING id`);
  check('marking a thread read still works (markAsRead)', readReceipt.rows.length === 1, readReceipt.error);
  const hidden = await as(db, HELPER, `UPDATE public.conversation_participants SET deleted_at = now() WHERE conversation_id = '${OUTSIDER_THREAD}' AND user_id = '${HELPER}'`);
  check('hiding a thread still works (softDeleteConversation)', !hidden.error && hidden.count === 1, hidden);
  const own = await as(db, HELPER, `DELETE FROM public.messages WHERE sender_id = '${HELPER}' RETURNING id`);
  check('deleting your own message is unchanged', own.rows.length === 1, own.error);

  const started = await as(db, HELPER, `SELECT public.rpc_get_or_create_dm_conversation('${HELPER}', '${ADMIN}') AS id`);
  check('the server function still starts a conversation', Boolean(started.rows[0]?.id), started.error);
  const reopened = await as(db, HELPER, `SELECT public.rpc_get_or_create_dm_conversation('${HELPER}', '${ADMIN}') AS id`);
  check('...and finds it again next time', reopened.rows[0]?.id === started.rows[0]?.id);
  const forOthers = await as(db, OUTSIDER, `SELECT public.rpc_get_or_create_dm_conversation('${POSTER}', '${HELPER}') AS id`);
  check('...but not for two other people', /one of the participants/.test(forOthers.error ?? ''), forOthers);

  for (const env of ['production', 'staging']) {
    await db.exec(rollback(env, MESSAGING));
    const back = await as(db, OUTSIDER, WAYS_IN[0][2]);
    check(`rollback (${env}): restores the previous privileges`, !back.error, back.error);
    await db.exec(`DELETE FROM public.conversation_participants WHERE user_id = '${OUTSIDER}' AND conversation_id = '${PRIVATE_THREAD}'`);
    await db.exec(messagingSql);
  }
  await db.close();
}
{
  const db = await freshMessaging();
  // A grant made to one column only does not show up as a table privilege.
  await db.exec(messagingSql.replace(/FROM authenticated;\n\nREVOKE UPDATE, TRUNCATE/, 'FROM authenticated;\nGRANT UPDATE (conversation_id) ON public.conversation_participants TO authenticated;\n\nREVOKE UPDATE, TRUNCATE'))
    .then(() => check('refuses to finish if a column grant still lets clients move a membership', false))
    .catch((e) => check('refuses to finish if a column grant still lets clients move a membership', /can move a membership/.test(e.message), e.message));
  await db.close();
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
