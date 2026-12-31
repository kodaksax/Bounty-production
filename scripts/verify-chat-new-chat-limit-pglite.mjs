/* scripts/verify-chat-new-chat-limit-pglite.mjs
 *
 * Runs 20261231130000_chat_new_chats_daily_limit.sql (and its rollback) on
 * in-process PostgreSQL (PGlite), with the money-held predicate
 * (20261002180000) from git.
 *
 *   node scripts/verify-chat-new-chat-limit-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const NAME = '20261231130000_chat_new_chats_daily_limit';
const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/${NAME}.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${NAME}.down.sql`, 'utf8');
function extract(file, fn) {
  const src = fs.readFileSync(`${REPO}/supabase/migrations/${file}`, 'utf8');
  const m = src.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\([\\s\\S]*?\\n\\$\\$;`));
  if (!m) throw new Error(`${fn} not found in ${file}`);
  return m[0];
}
const FUNDING_HELD = extract('20261002180000_bounty_funding_status_read_model.sql', 'fn_bounty_funding_held');

const db = await PGlite.create();
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const P = '00000000-0000-0000-0000-0000000000a1';   // poster, never hired
const Q = '00000000-0000-0000-0000-0000000000a2';   // poster who hired before
const S = '00000000-0000-0000-0000-0000000000a3';   // staff poster (is_internal)
const X = '00000000-0000-0000-0000-0000000000a4';   // someone with no offer to P
const B = '10000000-0000-0000-0000-000000000001';   // P's open job
const B2 = '10000000-0000-0000-0000-000000000002';  // P's second open job
const BQ = '10000000-0000-0000-0000-000000000003';  // Q's open job
const BQ_OLD = '10000000-0000-0000-0000-000000000004'; // Q's earlier job, money held then released
const BS = '10000000-0000-0000-0000-000000000005';  // S's open job
const applicant = (i) => `00000000-0000-0000-0000-0000000001${String(i).padStart(2, '0')}`;

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_internal boolean NOT NULL DEFAULT false);
CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, poster_id uuid, user_id uuid, accepted_by uuid,
  status text NOT NULL, payment_architecture_version int DEFAULT 1);
CREATE TABLE public.bounty_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, status text DEFAULT 'pending');
CREATE TABLE public.wallet_transactions (id serial, bounty_id uuid, type text, status text);
CREATE TABLE public.bounty_payments (id serial, bounty_id uuid, status text);
CREATE TABLE public.bounty_v3_funding (id serial, bounty_id uuid, state text);
CREATE TABLE public.conversations (id uuid PRIMARY KEY, bounty_id uuid);
CREATE TABLE public.conversation_participants (conversation_id uuid, user_id uuid, deleted_at timestamptz);
CREATE TABLE public.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid NOT NULL, sender_id uuid NOT NULL,
  text text NOT NULL, message_type text DEFAULT 'text', event_type text,
  created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamp);

INSERT INTO public.profiles (id, is_internal) VALUES ('${P}', false), ('${Q}', false), ('${S}', true), ('${X}', false);
INSERT INTO public.bounties (id, poster_id, status) VALUES
  ('${B}', '${P}', 'open'), ('${B2}', '${P}', 'open'), ('${BQ}', '${Q}', 'open'), ('${BQ_OLD}', '${Q}', 'cancelled'), ('${BS}', '${S}', 'open');
INSERT INTO public.wallet_transactions (bounty_id, type, status) VALUES ('${BQ_OLD}', 'escrow', 'completed'), ('${BQ_OLD}', 'refund', 'completed');
`);
for (let i = 1; i <= 20; i++) {
  await db.exec(`INSERT INTO public.profiles (id) VALUES ('${applicant(i)}')`);
}
await db.exec(FUNDING_HELD);
await db.exec(MIGRATION);

let n = 0;
// A chat between `a` and `b`, for job `bounty` (or none); `offerOn` adds b's offer on that job.
async function chat(a, b, bounty, offerOn = bounty) {
  n += 1;
  const id = `30000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
  await db.exec(`INSERT INTO public.conversations VALUES ('${id}', ${bounty ? `'${bounty}'` : 'NULL'});
    INSERT INTO public.conversation_participants (conversation_id, user_id) VALUES ('${id}', '${a}'), ('${id}', '${b}');`);
  if (offerOn) await db.exec(`INSERT INTO public.bounty_requests (bounty_id, hunter_id) VALUES ('${offerOn}', '${b}')`);
  return id;
}
async function send(conv, sender, text = 'Hi, are you free Saturday?', extra = {}) {
  const cols = ['conversation_id', 'sender_id', 'text', ...Object.keys(extra)];
  const vals = [conv, sender, text, ...Object.values(extra)];
  try {
    await db.query(`INSERT INTO public.messages (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, vals);
    return 'ok';
  } catch (e) {
    return { code: e.code, message: e.message, detail: e.detail, hint: e.hint };
  }
}
const ago = (minutes) => ({ created_at: new Date(Date.now() - minutes * 60_000).toISOString() });
const limited = (r) => typeof r === 'object' && r.code === '23514' && r.message === 'chat_new_chats_daily_limit' && r.detail === '3';

console.log('A poster who has never hired');
let a = 0;
const c1 = await chat(P, applicant(++a), B);
const c2 = await chat(P, applicant(++a), B);
const c3 = await chat(P, applicant(++a), B2);
check('1st new applicant chat passes', await send(c1, P) === 'ok');
check('2nd passes', await send(c2, P) === 'ok');
check('3rd (other job) passes', await send(c3, P) === 'ok');
const c4 = await chat(P, applicant(++a), B);
let r = await send(c4, P);
check('4th new chat in 24 hours is refused (DETAIL = limit)', limited(r), r);
check('...with a friendly hint that replies still work', /reply to anyone who messages you/.test(r.hint ?? ''), r.hint);
check('more messages in a chat already started pass', await send(c1, P, 'Also, bring a ladder') === 'ok');
check('the applicant can still write first in the 4th chat', await send(c4, applicant(a), 'Hi, I applied!') === 'ok');
check('...and the poster can then reply there', await send(c4, P, 'Great, thanks') === 'ok');
const c5 = await chat(P, applicant(++a), B);
check('a 5th new chat is still refused', limited(await send(c5, P)));
check('event cards are never limited', await send(c5, P, 'offer card', { event_type: 'offer_accepted' }) === 'ok');
check('system rows are never limited', await send(c5, P, 'system', { message_type: 'system' }) === 'ok');

console.log('A DM with an applicant that is not tied to the job');
const cdm = await chat(P, applicant(++a), null, B);
check('counts as an applicant chat: refused', limited(await send(cdm, P)));
const cx = await chat(P, X, null, null);
check('a chat with someone who made no offer to P is not limited', await send(cx, P) === 'ok');

console.log('The 24-hour window');
const P2 = '00000000-0000-0000-0000-0000000000a9';
const BP2 = '10000000-0000-0000-0000-000000000009';
await db.exec(`INSERT INTO public.profiles (id) VALUES ('${P2}'); INSERT INTO public.bounties (id, poster_id, status) VALUES ('${BP2}', '${P2}', 'open');`);
for (let i = 0; i < 3; i++) {
  const c = await chat(P2, applicant(++a), BP2);
  await send(c, P2, 'old hello', ago(60 * 25));
}
check('chats started over 24 hours ago do not count', await send(await chat(P2, applicant(++a), BP2), P2) === 'ok');
const cdel = await chat(P2, applicant(++a), BP2);
await send(cdel, P2, 'hello', ago(10));
await db.exec(`UPDATE public.messages SET deleted_at = now() WHERE conversation_id = '${cdel}'`);
await send(await chat(P2, applicant(++a), BP2), P2);
check('a deleted first message still counts (3 in window): next refused', limited(await send(await chat(P2, applicant(++a), BP2), P2)));

console.log('Who is not limited');
for (let i = 0; i < 4; i++) await send(await chat(Q, applicant(++a), BQ), Q);
check('a poster who had money held before: 5th new chat passes', await send(await chat(Q, applicant(++a), BQ), Q) === 'ok');
for (let i = 0; i < 4; i++) await send(await chat(S, applicant(++a), BS), S);
check('an internal account: 5th new chat passes', await send(await chat(S, applicant(++a), BS), S) === 'ok');
await db.exec(`INSERT INTO public.wallet_transactions (bounty_id, type, status) VALUES ('${B}', 'escrow', 'completed')`);
check('once P hires (money held), the limit lifts', await send(await chat(P, applicant(++a), B2), P) === 'ok');
await db.exec(`UPDATE public.wallet_transactions SET status = 'void' WHERE bounty_id = '${B}'`);
check('...and a void escrow does not count as paid', limited(await send(await chat(P, applicant(++a), B), P)));
await db.exec(`BEGIN; SET LOCAL bounty.skip_new_chat_limit = 'on';`);
r = await send(await chat(P, applicant(++a), B), P);
await db.exec('COMMIT');
check('the server-side bypass setting works', r === 'ok', r);

console.log('Helpers');
const H = applicant(19);
const hb = '10000000-0000-0000-0000-000000000010';
await db.exec(`INSERT INTO public.bounties (id, poster_id, status) VALUES ('${hb}', '${X}', 'open')`);
let helperOk = true;
for (let i = 0; i < 5; i++) {
  const c = await chat(H, `00000000-0000-0000-0000-0000000002${String(i).padStart(2, '0')}`, hb, null);
  await db.exec(`INSERT INTO public.profiles (id) VALUES ('00000000-0000-0000-0000-0000000002${String(i).padStart(2, '0')}') ON CONFLICT DO NOTHING`);
  if (await send(c, H) !== 'ok') helperOk = false;
}
check('a helper starting chats is never limited', helperOk);

console.log('Grants');
const g = await db.query(`SELECT has_function_privilege('authenticated', 'public.fn_messages_new_chat_daily_limit()', 'EXECUTE') AS t,
  has_function_privilege('authenticated', 'public.fn_poster_has_paid_once(uuid)', 'EXECUTE') AS p,
  has_function_privilege('anon', 'public.fn_poster_has_paid_once(uuid)', 'EXECUTE') AS pa`);
check('clients cannot call the trigger function or the helper', !g.rows[0].t && !g.rows[0].p && !g.rows[0].pa, g.rows[0]);

console.log('Re-apply and rollback');
await db.exec(MIGRATION);
check('applies twice', limited(await send(await chat(P, applicant(++a), B), P)));
const trig = await db.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'a02_messages_new_chat_daily_limit'`);
check('one trigger after applying twice', trig.rows[0].n === 1, trig.rows[0]);
await db.exec(ROLLBACK);
check('after rollback new chats pass again', await send(await chat(P, applicant(++a), B), P) === 'ok');
const left = await db.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('fn_messages_new_chat_daily_limit', 'fn_poster_has_paid_once')`);
check('rollback removes both functions', left.rows[0].n === 0, left.rows[0]);
await db.exec(MIGRATION);
check('re-applies after rollback', limited(await send(await chat(P, applicant(++a), B), P)));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
