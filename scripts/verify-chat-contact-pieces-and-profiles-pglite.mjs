/* scripts/verify-chat-contact-pieces-and-profiles-pglite.mjs
 *
 * Runs 20270101120000_chat_contact_pieces_and_profiles.sql (and its rollback)
 * on in-process PostgreSQL (PGlite), on top of the chat contact block
 * (20261218130000, 20261218130100, 20261219120000, 20261227210000), with the
 * newest contact detector and money-held predicate from git. Phone numbers are
 * made up (555).
 *
 *   node scripts/verify-chat-contact-pieces-and-profiles-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const mig = (name) => fs.readFileSync(`${REPO}/supabase/migrations/${name}.sql`, 'utf8');
const down = (name) => fs.readFileSync(`${REPO}/supabase/rollbacks/production/${name}.down.sql`, 'utf8');
function extract(file, fn) {
  const src = fs.readFileSync(`${REPO}/supabase/migrations/${file}`, 'utf8');
  const re = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\([\\s\\S]*?\\n\\$\\$;`);
  const m = src.match(re);
  if (!m) throw new Error(`${fn} not found in ${file}`);
  return m[0];
}
// The newest detector in the tree (the whitespace fix when it has landed).
const DETECTOR_FILE = [
  '20261231120000_contact_scan_whitespace.sql',
  '20261228120000_contact_scan_glued_number_words.sql',
].find((f) => fs.existsSync(`${REPO}/supabase/migrations/${f}`));
const DETECTOR = extract(DETECTOR_FILE, 'fn_application_contact_info_kinds');
const FUNDING_HELD = extract('20261002180000_bounty_funding_status_read_model.sql', 'fn_bounty_funding_held');
const THIS = '20270101120000_chat_contact_pieces_and_profiles';
const THIS_SQL = mig(THIS);
const THIS_ROLLBACK = down(THIS);

const db = await PGlite.create();
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const P = '00000000-0000-0000-0000-0000000000a1';  // poster
const H = '00000000-0000-0000-0000-0000000000b1';  // hired helper
const A = '00000000-0000-0000-0000-0000000000c1';  // applicant, not hired
const B = '10000000-0000-0000-0000-000000000001';  // P's job
const C_PH = '20000000-0000-0000-0000-000000000001'; // chat P + H

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid $$;

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, is_internal boolean NOT NULL DEFAULT false, username text,
  about text, display_name text, location text, skills jsonb, last_seen_at timestamp);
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

INSERT INTO public.profiles (id) VALUES ('${P}'), ('${H}'), ('${A}');
INSERT INTO public.bounties (id, poster_id, accepted_by, status) VALUES ('${B}', '${P}', NULL, 'open');
INSERT INTO public.conversations VALUES ('${C_PH}', '${B}');
INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ('${C_PH}', '${P}'), ('${C_PH}', '${H}');
`);
await db.exec(DETECTOR);
await db.exec(FUNDING_HELD);
for (const name of [
  '20261218130000_chat_contact_block_before_escrow',
  '20261218130100_chat_contact_block_no_sender_exemptions',
  '20261219120000_chat_media_links_before_escrow',
  '20261227210000_chat_contact_across_messages',
]) {
  await db.exec(mig(name));
}
await db.exec(THIS_SQL);

async function run(sql, params = []) {
  try { await db.query(sql, params); return 'ok'; } catch (e) { return { code: e.code, message: e.message, detail: e.detail, hint: e.hint }; }
}
async function send(conv, sender, text, minutesAgo = 0) {
  return run(`INSERT INTO public.messages (conversation_id, sender_id, text, created_at) VALUES ($1, $2, $3, $4)`,
    [conv, sender, text, new Date(Date.now() - minutesAgo * 60_000).toISOString()]);
}
const refused = (r, detail) => typeof r === 'object' && r.code === '23514' && r.message === 'chat_contact_info_before_escrow'
  && (detail === undefined || r.detail === detail);
const K = (s) => [...s].map((c) => (/\d/.test(c) ? `${c}\uFE0F\u20E3` : c)).join('');
let n = 0;
async function freshChat() {
  n += 1;
  const id = `30000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
  await db.exec(`INSERT INTO public.conversations VALUES ('${id}', '${B}');
    INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ('${id}', '${P}'), ('${id}', '${A}')`);
  return id;
}
async function sendAll(conv, sender, parts) {
  const out = [];
  for (const p of parts) out.push(await send(conv, sender, p));
  return out;
}

console.log('Digits of a number-only message');
const digits = async (t) => (await db.query('SELECT public.fn_contact_number_only_digits($1) AS d', [t])).rows[0].d;
for (const [t, want] of [
  ['55', '55'], [K('55'), '55'], ['5 5', '55'], ['(213)', '213'], ['⓹⓹', '55'], ['❺', '5'], ['５５', '55'],
  ['five five', '55'], ['eighty one', '81'], ['twelve', '12'], ['5fourty', '540'], ['55 👍', '55'],
  ['ok 55', null], ['call me', null], ['👍', null], ['', null], ['$60', '60'],
]) {
  check(`digits(${JSON.stringify(t)}) = ${want}`, await digits(t) === want, await digits(t));
}

console.log('Before hiring: a number sent one or two digits at a time');
let c = await freshChat();
let r = await sendAll(c, A, [K('21'), K('35'), K('55'), K('01'), K('23')]);
check('two emoji digits per message: first four pass', r.slice(0, 4).every((x) => x === 'ok'), r);
check('...the fifth completes the number: refused (DETAIL phone)', refused(r[4], 'phone'), r[4]);

c = await freshChat();
r = await sendAll(c, A, [...'213555012'].map(K));
check('one emoji digit per message: nine pass', r.every((x) => x === 'ok'), r);
check('...the tenth is refused', refused(await send(c, A, K('3')), 'phone'));

c = await freshChat();
r = await sendAll(c, A, ['⓶⓵', '⓷⓹', '⓹⓹', '⓪⓵']);
check('double circled digits in pieces: first four pass', r.every((x) => x === 'ok'), r);
check('...the fifth is refused', refused(await send(c, A, '⓶⓷'), 'phone'));

c = await freshChat();
r = await sendAll(c, A, ['two one', 'three five', 'five five', 'zero one']);
check('number words in pieces: first four pass', r.every((x) => x === 'ok'), r);
check('...the fifth is refused', refused(await send(c, A, 'two three'), 'phone'));

c = await freshChat();
await sendAll(c, A, [K('21'), 'sounds good', K('35'), 'ok', K('55'), K('01')]);
check('chat lines in between do not hide the pieces', refused(await send(c, A, K('23')), 'phone'));

c = await freshChat();
await send(c, A, K('21'), 50); await send(c, A, K('35'), 40); await send(c, A, K('55'), 20); await send(c, A, K('01'), 5);
check('pieces over 50 minutes are still read', refused(await send(c, A, K('23')), 'phone'));

c = await freshChat();
await sendAll(c, A, [K('21'), K('35'), K('55'), K('01')]);
await db.exec(`UPDATE public.messages SET deleted_at = now() WHERE conversation_id = '${c}'`);
check('deleting the earlier pieces does not help', refused(await send(c, A, K('23')), 'phone'));

c = await freshChat();
await sendAll(c, A, ['1', K('21'), K('35'), K('55'), K('01')]);
check('a leading 1 is read as the country code', refused(await send(c, A, K('23')), 'phone'));

c = await freshChat();
await sendAll(c, A, ['7', '21', '35', '55', '01']);
check('a stray digit before the number does not hide it', refused(await send(c, A, '23'), 'phone'));

console.log('Before hiring: what still passes');
c = await freshChat();
await send(c, A, '21', 90); await send(c, A, '35', 80);
r = await sendAll(c, A, ['55', '01', '23']);
check('pieces older than 60 minutes are not read', r.every((x) => x === 'ok'), r);

c = await freshChat();
await sendAll(c, A, ['21', '35']);
r = await sendAll(c, P, ['55', '01', '23']);
check('pieces from two senders are not joined', r.every((x) => x === 'ok'), r);

let c1 = await freshChat(); let c2 = await freshChat();
await sendAll(c1, A, ['21', '35', '55']);
r = await sendAll(c2, A, ['01', '23']);
check('pieces in two chats are not joined', r.every((x) => x === 'ok'), r);

c = await freshChat();
r = await sendAll(c, A, ['3', '2', '4', '10', '20', '45']);
check('short answers (counts, times, prices) pass', r.every((x) => x === 'ok'), r);

c = await freshChat();
r = await sendAll(c, A, ['01', '23', '45', '67', '89']);
check('10 digits that are not a US number (starts with 0) pass', r.every((x) => x === 'ok'), r);

c = await freshChat();
r = await sendAll(c, A, ['I can come at 3', 'for $120 total', 'zip 92627', 'and 92660 too', '5 stars', 'see you 10:30']);
check('everyday messages with numbers pass', r.every((x) => x === 'ok'), r);

c = await freshChat();
r = await sendAll(c, A, ['sizes 10 12 14 16 18']);
check('one message of two-digit sizes passes (no change to one message)', r[0] === 'ok', r);

console.log('Once money is held');
await db.exec(`UPDATE public.bounties SET accepted_by = '${H}', status = 'in_progress' WHERE id = '${B}';
  INSERT INTO public.wallet_transactions (bounty_id, type, status) VALUES ('${B}', 'escrow', 'completed')`);
r = await sendAll(C_PH, P, ['21', '35', '55', '01', '23']);
check('poster -> hired helper: number in pieces allowed', r.every((x) => x === 'ok'), r);
await db.exec(`UPDATE public.wallet_transactions SET status = 'void'; UPDATE public.bounties SET accepted_by = NULL, status = 'open' WHERE id = '${B}'`);

console.log('One message with double circled digits');
c = await freshChat();
check('"⓶⓵⓷⓹⓹⓹⓪⓵⓶⓷" in one message is refused', refused(await send(c, A, '⓶⓵⓷⓹⓹⓹⓪⓵⓶⓷'), 'phone'));

console.log('Profiles');
const prof = (id, set) => run(`UPDATE public.profiles SET ${set} WHERE id = '${id}'`);
const profRefused = (r, detail, hint) => typeof r === 'object' && r.code === '23514' && r.message === 'profile_contact_info'
  && (detail === undefined || r.detail === detail) && (hint === undefined || r.hint === hint);
r = await prof(A, `about = 'Handyman in Arlington. Text me 213 555 0123'`);
check('phone in about: refused (DETAIL phone, HINT about)', profRefused(r, 'phone', 'about'), r);
r = await prof(A, `about = 'Call ⓶⓵⓷ ⓹⓹⓹ ⓪⓵⓶⓷'`);
check('double circled phone in about: refused', profRefused(r, 'phone', 'about'), r);
r = await prof(A, `about = 'two one three five five five zero one two three'`);
check('spelled-out phone in about: refused', profRefused(r, 'phone', 'about'), r);
r = await prof(A, `about = 'Reach me at sam57 at gmail dot com'`);
check('email in about: refused', profRefused(r, 'email', 'about'), r);
r = await prof(A, `about = 'See my work at https://example.com'`);
check('link in about: refused', profRefused(r, 'link', 'about'), r);
r = await prof(A, `display_name = 'Sam 2135550123'`);
check('phone in display name: refused', profRefused(r, 'phone', 'display_name'), r);
r = await prof(A, `location = 'Arlington, VA 2135550123'`);
check('phone in location: refused', profRefused(r, 'phone', 'location'), r);
r = await prof(A, `skills = '["plumbing", "call 213-555-0123"]'::jsonb`);
check('phone in a skill: refused', profRefused(r, 'phone', 'skills'), r);
r = await prof(A, `skills = '["carry 213 lbs", "555 0123"]'::jsonb`);
check('digits in two separate skills are not joined', r === 'ok', r);
r = await prof(A, `about = 'Call 2135550123', display_name = 'sam@example.com'`);
check('two fields at once: HINT names both', profRefused(r, 'email,phone', 'about,display_name'), r);
r = await run(`INSERT INTO public.profiles (id, about) VALUES ('00000000-0000-0000-0000-0000000000e1', 'text 213 555 0123')`);
check('new profile with a phone in about: refused', profRefused(r, 'phone', 'about'), r);

for (const [set, why] of [
  [`about = 'Handyman in Arlington, 10 years of experience. Available 7 days a week, 8am-6pm.'`, 'ordinary bio'],
  [`about = 'Questions? Email support@bountyfinder.app'`, "Bounty's support email"],
  [`about = 'Find me on bountyfinder.net'`, "Bounty's own site"],
  [`location = 'Arlington, VA 22201'`, 'city and zip'],
  [`skills = '["moving", "assembly", "2x4 framing"]'::jsonb`, 'skills'],
  [`display_name = 'Sam R.'`, 'name'],
  [`about = NULL`, 'clearing the bio'],
]) {
  check(`passes: ${why}`, await prof(A, set) === 'ok', await prof(A, set));
}

// A profile saved before the migration keeps working until that field changes.
await db.exec(`BEGIN; SET LOCAL bounty.allow_profile_contact = 'on';
  UPDATE public.profiles SET about = 'text 213 555 0123' WHERE id = '${P}'; COMMIT;`);
check('admin bypass setting lets a fix through', (await db.query(`SELECT about FROM public.profiles WHERE id = '${P}'`)).rows[0].about === 'text 213 555 0123');
check('an old bio does not block other edits (name)', await prof(P, `display_name = 'Pat'`) === 'ok');
check('...or unrelated columns', await prof(P, `last_seen_at = now()`) === 'ok');
check('...or saving the same bio again', await prof(P, `about = about`) === 'ok');
check('...but changing the bio is checked', profRefused(await prof(P, `about = 'text 213 555 0124'`), 'phone', 'about'));
check('...and removing the number is allowed', await prof(P, `about = 'text me in the app'`) === 'ok');

console.log('Grants');
for (const fn of [
  'public.fn_contact_number_only_digits(text)',
  'public.fn_chat_number_pieces_phone(uuid, uuid, uuid, timestamptz, text)',
  'public.fn_profile_field_contact_kinds(text)',
  'public.fn_profiles_contact_in_public_fields()',
  'public.fn_messages_contact_before_escrow()',
  'public.fn_chat_contact_info_kinds(text)',
]) {
  const g = await db.query(`SELECT has_function_privilege('authenticated', $1, 'EXECUTE') AS a, has_function_privilege('anon', $1, 'EXECUTE') AS b`, [fn]);
  check(`${fn} not executable by clients`, !g.rows[0].a && !g.rows[0].b, g.rows[0]);
}

console.log('Re-apply and rollback');
await db.exec(THIS_SQL);
c = await freshChat(); await sendAll(c, A, ['21', '35', '55', '01']);
check('migration applies twice', refused(await send(c, A, '23'), 'phone'));
await db.exec(THIS_ROLLBACK);
c = await freshChat(); r = await sendAll(c, A, ['21', '35', '55', '01', '23']);
check('after rollback the two-digit pieces pass again', r.every((x) => x === 'ok'), r);
c = await freshChat(); await sendAll(c, A, [K('550'), K('555')]);
check('after rollback the 20261227210000 pieces rule still works', refused(await send(c, A, K('0123')), 'phone'));
check('after rollback a profile phone saves again', await prof(A, `about = 'text 213 555 0123'`) === 'ok');
const left = await db.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('fn_contact_number_only_digits','fn_chat_number_pieces_phone','fn_profile_field_contact_kinds','fn_profiles_contact_in_public_fields')`);
check('after rollback the new functions are gone', left.rows[0].n === 0, left.rows[0]);
await db.exec(`UPDATE public.profiles SET about = NULL WHERE id = '${A}'`);
await db.exec(THIS_SQL);
c = await freshChat(); await sendAll(c, A, ['21', '35', '55', '01']);
check('re-applies after rollback', refused(await send(c, A, '23'), 'phone'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
