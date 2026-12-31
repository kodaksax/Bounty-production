/* scripts/verify-chat-contact-across-messages-pglite.mjs
 *
 * Runs 20261227210000_chat_contact_across_messages.sql (and its rollback) on
 * in-process PostgreSQL (PGlite), on top of the chat contact block
 * (20261218130000, 20261218130100, 20261219120000), with the newest contact
 * detector (20261227120000) and money-held predicate (20261002180000) from git.
 * Phone numbers are made up (555).
 *
 *   node scripts/verify-chat-contact-across-messages-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const NAME = '20261218130000_chat_contact_block_before_escrow';
const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/${NAME}.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${NAME}.down.sql`, 'utf8');
// Follow-up: no sender is exempt (is_internal marks QA/test accounts, not staff).
const FIX = '20261218130100_chat_contact_block_no_sender_exemptions';
const FIX_SQL = fs.readFileSync(`${REPO}/supabase/migrations/${FIX}.sql`, 'utf8');
const FIX_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${FIX}.down.sql`, 'utf8');
// This migration: links, photos and files wait for money held too.
const MEDIA = '20261219120000_chat_media_links_before_escrow';
const MEDIA_SQL = fs.readFileSync(`${REPO}/supabase/migrations/${MEDIA}.sql`, 'utf8');
const MEDIA_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${MEDIA}.down.sql`, 'utf8');
// This migration: a number or email spread over several messages.
const SPREAD = '20261227210000_chat_contact_across_messages';
const SPREAD_SQL = fs.readFileSync(`${REPO}/supabase/migrations/${SPREAD}.sql`, 'utf8');
const SPREAD_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${SPREAD}.down.sql`, 'utf8');
function extract(file, fn) {
  const src = fs.readFileSync(`${REPO}/supabase/migrations/${file}`, 'utf8');
  const re = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\([\\s\\S]*?\\n\\$\\$;`);
  const m = src.match(re);
  if (!m) throw new Error(`${fn} not found in ${file}`);
  return m[0];
}
// The newest definition: spacing (20261231120000), glued number words (20261228120000) and split numbers (20261227120000) on top of look-alike digits, two-digit words, spelled-out runs and the review fixes.
const DETECTOR = extract('20261231120000_contact_scan_whitespace.sql', 'fn_application_contact_info_kinds');
const FUNDING_HELD = extract('20261002180000_bounty_funding_status_read_model.sql', 'fn_bounty_funding_held');

const db = await PGlite.create();
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const P = '00000000-0000-0000-0000-0000000000a1';  // poster
const H = '00000000-0000-0000-0000-0000000000b1';  // hired helper
const A = '00000000-0000-0000-0000-0000000000c1';  // applicant, not hired
const S = '00000000-0000-0000-0000-0000000000d1';  // staff (is_internal)
const B = '10000000-0000-0000-0000-000000000001';  // P's job, H hired
const C_PH = '20000000-0000-0000-0000-000000000001'; // chat P + H
const C_PA = '20000000-0000-0000-0000-000000000002'; // chat P + A
const C_SA = '20000000-0000-0000-0000-000000000003'; // chat S + A

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid $$;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_internal boolean NOT NULL DEFAULT false);
CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, poster_id uuid, user_id uuid, accepted_by uuid,
  status text NOT NULL, payment_architecture_version int DEFAULT 1);
CREATE TABLE public.wallet_transactions (id serial, bounty_id uuid, type text, status text);
CREATE TABLE public.bounty_payments (id serial, bounty_id uuid, status text);
CREATE TABLE public.bounty_v3_funding (id serial, bounty_id uuid, state text);
CREATE TABLE public.conversations (id uuid PRIMARY KEY, bounty_id uuid);
CREATE TABLE public.conversation_participants (conversation_id uuid, user_id uuid, deleted_at timestamptz);
CREATE TABLE public.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid NOT NULL, sender_id uuid NOT NULL,
  text text NOT NULL, message_type text DEFAULT 'text', event_type text, ref_id uuid, is_pinned boolean DEFAULT false,
  media_url text, attachment_url text, created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamp);

INSERT INTO public.profiles (id, is_internal) VALUES ('${P}', false), ('${H}', false), ('${A}', false), ('${S}', true);
INSERT INTO public.bounties (id, poster_id, accepted_by, status) VALUES ('${B}', '${P}', NULL, 'open');
INSERT INTO public.conversations VALUES ('${C_PH}', '${B}'), ('${C_PA}', '${B}'), ('${C_SA}', NULL);
INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES
  ('${C_PH}', '${P}'), ('${C_PH}', '${H}'), ('${C_PA}', '${P}'), ('${C_PA}', '${A}'), ('${C_SA}', '${S}'), ('${C_SA}', '${A}');
`);
await db.exec(DETECTOR);
await db.exec(FUNDING_HELD);
await db.exec(MIGRATION);
await db.exec(FIX_SQL);
await db.exec(MEDIA_SQL);
await db.exec(SPREAD_SQL);

async function send(conv, sender, text, extra = {}) {
  const cols = ['conversation_id', 'sender_id', 'text', ...Object.keys(extra)];
  const vals = [conv, sender, text, ...Object.values(extra)];
  try {
    await db.query(`INSERT INTO public.messages (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, vals);
    return 'ok';
  } catch (e) {
    return { code: e.code, message: e.message, detail: e.detail };
  }
}
const refused = (r, detail) => typeof r === 'object' && r.code === '23514' && r.message === 'chat_contact_info_before_escrow'
  && (detail === undefined || r.detail === detail);
async function exec(sql) {
  try { await db.exec(sql); return 'ok'; } catch (e) { return { code: e.code, message: e.message, detail: e.detail }; }
}
const PHOTO = 'https://example.supabase.co/storage/v1/object/public/bounty-attachments/messages/a.jpg';


const K = (s) => [...s].map((c) => (/\d/.test(c) ? `${c}\uFE0F\u20E3` : c)).join('');
// Each test uses its own conversation so earlier sends don't mix in.
let n = 0;
async function freshChat() {
  n += 1;
  const id = `30000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
  await db.exec(`INSERT INTO public.conversations VALUES ('${id}', '${B}');
    INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ('${id}', '${P}'), ('${id}', '${A}')`);
  return id;
}
async function sendAt(conv, sender, text, minutesAgo) {
  return send(conv, sender, text, { created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() });
}

console.log('Before hiring: a number in pieces');
let c = await freshChat();
check('Dec 26 shape, part 1 "550" passes', await send(c, A, K('550')) === 'ok');
check('part 2 "555" passes', await send(c, A, K('555')) === 'ok');
check('part 3 completes the number: refused (DETAIL phone)', refused(await send(c, A, K('0123')), 'phone'));

c = await freshChat();
check('3 + 7 in two messages: first passes', await send(c, A, K('213')) === 'ok');
check('...second refused', refused(await send(c, A, K('5550123')), 'phone'));

c = await freshChat();
check('plain digits in pieces: first passes', await send(c, A, '213 555') === 'ok');
check('...second refused', refused(await send(c, A, '0123'), 'phone'));

c = await freshChat();
check('words between the pieces: text passes', await send(c, A, 'To get started kindly reach out directly') === 'ok');
await send(c, A, K('213'));
check('...the number still refused', refused(await send(c, A, K('5550123')), 'phone'));

c = await freshChat();
check('the other person writing in between does not help: part 1', await send(c, A, K('213555')) === 'ok');
check('...other person replies', await send(c, P, 'ok?') === 'ok');
check('...part 2 refused', refused(await send(c, A, K('0123')), 'phone'));

c = await freshChat();
check('email in pieces: name passes', await send(c, A, 'sam57') === 'ok');
check('...@gmail.com refused (DETAIL email)', refused(await send(c, A, '@gmail.com'), 'email'));

console.log('Before hiring: what still passes');
c = await freshChat();
check('pieces from two different senders are not joined: A', await send(c, A, K('213555')) === 'ok');
check('...P', await send(c, P, K('0123')) === 'ok');

let c1 = await freshChat(); let c2 = await freshChat();
check('pieces in two different chats are not joined: chat 1', await send(c1, A, '213555') === 'ok');
check('...chat 2', await send(c2, A, '0123') === 'ok');

c = await freshChat();
check('older than 30 minutes is not joined: old part', await sendAt(c, A, '213555', 45) === 'ok');
check('...new part passes', await send(c, A, '0123') === 'ok');

c = await freshChat();
check('only the last 4 earlier messages are read: part 1', await send(c, A, '213555') === 'ok');
for (const t of ['ok', 'see you', 'thanks', 'bye']) await send(c, A, t);
check('...part 6 passes', await send(c, A, '0123') === 'ok');

c = await freshChat();
check('deleted earlier messages are not read: part 1', await send(c, A, '213555') === 'ok');
await db.exec(`UPDATE public.messages SET deleted_at = now() WHERE conversation_id = '${c}'`);
check('...part 2 passes', await send(c, A, '0123') === 'ok');

c = await freshChat();
check('number words over several lines in one message: refused (DETAIL phone)', refused(await send(c, A, 'five five five\ntwo one two\nthree four five six'), 'phone'));
c = await freshChat();
check('line breaks inside pieces: part 1 passes', await send(c, A, 'five five five\ntwo') === 'ok');
check('...part 2 completes the number: refused', refused(await send(c, A, 'one two\r\nthree four\nfive six'), 'phone'));
c = await freshChat();
check('soft hyphens between digits: refused', refused(await send(c, A, '5\u00ad5\u00ad5\u00ad2\u00ad1\u00ad2\u00ad3\u00ad4\u00ad5\u00ad6'), 'phone'));
c = await freshChat();
check('a list on several lines passes', await send(c, A, 'Sizes:\n10\n12\n14\n16\n18') === 'ok');

c = await freshChat();
for (const [t, why] of [
  ['I can come at 3', 'time'], ['for $120 total', 'price'], ['2 people, 4 hours', 'counts'],
  ['zip 92627', 'zip'], ['and 92660 too', 'second zip'], ['5 stars', 'rating'],
]) {
  check(`everyday message passes (${why}): ${t}`, await send(c, A, t) === 'ok');
}

c = await freshChat();
await db.exec(`BEGIN; SET LOCAL bounty.allow_chat_contact = 'on';
  INSERT INTO public.messages (conversation_id, sender_id, text) VALUES ('${c}', '${A}', 'call 213 555 0123'); COMMIT;`);
check('an earlier full number does not block a new harmless piece', await send(c, A, '42') === 'ok');

console.log('Once money is held');
await db.exec(`UPDATE public.bounties SET accepted_by = '${H}', status = 'in_progress' WHERE id = '${B}';
  INSERT INTO public.wallet_transactions (bounty_id, type, status) VALUES ('${B}', 'escrow', 'completed')`);
check('poster -> hired helper: part 1', await send(C_PH, P, K('213555')) === 'ok');
check('...part 2 allowed', await send(C_PH, P, K('0123')) === 'ok');
await db.exec(`UPDATE public.wallet_transactions SET status = 'void'; UPDATE public.bounties SET accepted_by = NULL, status = 'open' WHERE id = '${B}'`);

console.log('Grants');
const g = await db.query(`SELECT has_function_privilege('authenticated', 'public.fn_messages_contact_before_escrow()', 'EXECUTE') AS a`);
check('trigger function not executable by clients', !g.rows[0].a, g.rows[0]);

console.log('Re-apply and rollback');
await db.exec(SPREAD_SQL);
c = await freshChat(); await send(c, A, '213555');
check('migration applies twice', refused(await send(c, A, '0123'), 'phone'));
await db.exec(SPREAD_ROLLBACK);
c = await freshChat(); await send(c, A, '213555');
check('after rollback the pieces pass again', await send(c, A, '0123') === 'ok');
check('after rollback a whole number is still refused', refused(await send(c, A, 'call 213 555 0123'), 'phone'));
check('after rollback a link is still refused', refused(await send(c, A, 'https://example.com'), 'link'));
await db.exec(SPREAD_SQL);
c = await freshChat(); await send(c, A, '213555');
check('re-applies after rollback', refused(await send(c, A, '0123'), 'phone'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
