/* scripts/verify-chat-contact-block-pglite.mjs
 *
 * Runs 20261218130000_chat_contact_block_before_escrow.sql (and its rollback)
 * on in-process PostgreSQL (PGlite), with the real contact detector
 * (fn_application_contact_info_kinds, 20261207190000) and the real
 * money-held predicate (fn_bounty_funding_held, 20261002180000) from git.
 *
 *   node scripts/verify-chat-contact-block-pglite.mjs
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
function extract(file, fn) {
  const src = fs.readFileSync(`${REPO}/supabase/migrations/${file}`, 'utf8');
  const re = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\([\\s\\S]*?\\n\\$\\$;`);
  const m = src.match(re);
  if (!m) throw new Error(`${fn} not found in ${file}`);
  return m[0];
}
// The newest definition: glued number words (20261228120000) and split numbers (20261227120000) on top of look-alike digits, two-digit words, spelled-out runs and the review fixes.
const DETECTOR = extract('20261228120000_contact_scan_glued_number_words.sql', 'fn_application_contact_info_kinds');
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
  text text NOT NULL, message_type text DEFAULT 'text', event_type text, ref_id uuid, is_pinned boolean DEFAULT false);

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
const refused = (r) => typeof r === 'object' && r.code === '23514' && r.message === 'chat_contact_info_before_escrow';

console.log('Before hiring (job open, no money held)');
for (const t of ['call me 415-555-0123', 'sam@gmail.com', 'sam @gmail . com', 'four one zero 5 five 5 0 one two three', 'Nine seven nine 2 seven 1 73 13 \n\nMessage me', 'Five five five 2 three 1 20 ninety \n\nI will be expecting your text', 'Reach me out ' + [...'5552310190'].map((d) => `${d}\uFE0F\u20E3`).join(''), [...'555231019'].map((d) => `${d}\uFE0F\u20E3`).join('') + ' and 0\uFE0F\u20E3', 'Five five five 2 three 1fourty eighty \n\nI will be expecting', 'sam at gmail dot com']) {
  check(`refused: ${t}`, refused(await send(C_PA, P, t)));
}
const both = await send(C_PA, A, 'text 415.555.0123 or sam@yahoo.com');
check('DETAIL lists phone,email', refused(both) && both.detail === 'phone,email', both);
check('ordinary text passes', await send(C_PA, A, 'I can come Friday at 5, $120 total') === 'ok');
check('a link passes (advisory only)', await send(C_PA, A, 'photos: https://example.com/a.jpg') === 'ok');
check('Bounty support email passes', await send(C_PA, A, 'I wrote to support@bountyfinder.app') === 'ok');
check('Bounty support phone passes', await send(C_PA, A, 'I called +1 (949) 370-0909') === 'ok');
check('system row passes', await send(C_PA, P, 'call 415-555-0123', { message_type: 'system' }) === 'ok');
check('internal/test account is NOT exempt', refused(await send(C_SA, S, 'their number is 415-555-0123')));
check('P+H refused while job open', refused(await send(C_PH, P, 'sam@gmail.com')));

console.log('Hired, but money not held');
await db.exec(`UPDATE public.bounties SET accepted_by = '${H}', status = 'in_progress' WHERE id = '${B}'`);
check('refused: hired, no escrow', refused(await send(C_PH, H, 'sam@gmail.com')));

console.log('Hired and escrow held (v1)');
await db.exec(`INSERT INTO public.wallet_transactions (bounty_id, type, status) VALUES ('${B}', 'escrow', 'completed')`);
check('poster -> hired helper allowed', await send(C_PH, P, 'call me 415-555-0123') === 'ok');
check('hired helper -> poster allowed', await send(C_PH, H, 'sam@gmail.com') === 'ok');
check('poster -> unhired applicant still refused', refused(await send(C_PA, P, 'sam@gmail.com')));
check('applicant -> poster still refused', refused(await send(C_PA, A, 'sam@gmail.com')));
await db.exec(`UPDATE public.bounties SET status = 'cancellation_requested' WHERE id = '${B}'`);
check('allowed while cancellation is pending', await send(C_PH, H, 'sam@gmail.com') === 'ok');

console.log('After release / refund');
await db.exec(`UPDATE public.bounties SET status = 'in_progress' WHERE id = '${B}';
  INSERT INTO public.wallet_transactions (bounty_id, type, status) VALUES ('${B}', 'refund', 'completed')`);
check('refused once escrow refunded', refused(await send(C_PH, H, 'sam@gmail.com')));
await db.exec(`DELETE FROM public.wallet_transactions WHERE type = 'refund'; UPDATE public.bounties SET status = 'completed' WHERE id = '${B}'`);
check('refused once job completed', refused(await send(C_PH, H, 'sam@gmail.com')));

console.log('v2 card payment');
await db.exec(`UPDATE public.bounties SET status = 'in_progress', payment_architecture_version = 2 WHERE id = '${B}'`);
check('v2 without authorized payment refused', refused(await send(C_PH, H, 'sam@gmail.com')));
await db.exec(`INSERT INTO public.bounty_payments (bounty_id, status) VALUES ('${B}', 'authorized')`);
check('v2 authorized allowed', await send(C_PH, H, 'sam@gmail.com') === 'ok');
await db.exec(`UPDATE public.bounties SET status = 'open', accepted_by = NULL WHERE id = '${B}'`);

console.log('Updates');
await db.exec(`INSERT INTO public.messages (conversation_id, sender_id, text) VALUES ('${C_PA}', '${P}', 'hello')`);
let upd;
try { await db.exec(`UPDATE public.messages SET text = 'sam@gmail.com' WHERE text = 'hello'`); upd = 'ok'; }
catch (e) { upd = { code: e.code, message: e.message }; }
check('editing text into contact details refused', refused(upd), upd);
let pin;
try { await db.exec(`UPDATE public.messages SET is_pinned = true WHERE text LIKE 'call me%'`); pin = 'ok'; } catch (e) { pin = e.message; }
check('pinning an old message with a number is untouched', pin === 'ok', pin);
let esc;
try {
  await db.exec(`BEGIN; SET LOCAL bounty.allow_chat_contact = 'on';
    INSERT INTO public.messages (conversation_id, sender_id, text) VALUES ('${C_PA}', '${P}', 'sam@gmail.com'); COMMIT;`);
  esc = 'ok';
} catch (e) { esc = e.message; await db.exec('ROLLBACK').catch(() => {}); }
check('maintenance escape works', esc === 'ok', esc);

console.log('rpc_chat_contact_allowed');
async function rpc(uid, conv) {
  await db.exec(`SELECT set_config('request.jwt.claims', '${JSON.stringify({ sub: uid })}', false)`);
  const r = await db.query(`SELECT public.rpc_chat_contact_allowed($1) AS ok`, [conv]);
  return r.rows[0].ok;
}
check('open job: false for poster', (await rpc(P, C_PH)) === false);
await db.exec(`UPDATE public.bounties SET status = 'in_progress', accepted_by = '${H}' WHERE id = '${B}'`);
check('hired + held: true for helper', (await rpc(H, C_PH)) === true);
check('non-member gets false', (await rpc(A, C_PH)) === false);
check('internal/test account gets false', (await rpc(S, C_SA)) === false);

console.log('Grants');
const g = await db.query(`SELECT
  has_function_privilege('authenticated', 'public.fn_chat_contact_allowed(uuid,uuid)', 'EXECUTE') AS a,
  has_function_privilege('authenticated', 'public.fn_chat_contact_info_kinds(text)', 'EXECUTE') AS b,
  has_function_privilege('anon', 'public.rpc_chat_contact_allowed(uuid)', 'EXECUTE') AS c,
  has_function_privilege('authenticated', 'public.rpc_chat_contact_allowed(uuid)', 'EXECUTE') AS d`);
check('internals not executable by clients, rpc only by authenticated',
  !g.rows[0].a && !g.rows[0].b && !g.rows[0].c && g.rows[0].d, g.rows[0]);

console.log('Re-apply and rollback');
await db.exec(MIGRATION);
await db.exec(FIX_SQL);
check('migrations apply twice', true);
await db.exec(FIX_ROLLBACK);
check('follow-up rollback restores the old internal exemption', (await rpc(S, C_SA)) === true);
await db.exec(ROLLBACK);
await db.exec(`UPDATE public.bounties SET status = 'open', accepted_by = NULL WHERE id = '${B}'`);
check('after rollback contact passes again', await send(C_PA, P, 'sam@gmail.com') === 'ok');
const left = await db.query(`SELECT count(*)::int n FROM pg_proc WHERE proname IN
  ('fn_chat_contact_allowed','fn_chat_contact_info_kinds','fn_messages_contact_before_escrow','rpc_chat_contact_allowed')`);
check('rollback removes all four functions', left.rows[0].n === 0, left.rows[0]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
