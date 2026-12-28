/* scripts/verify-chat-media-links-block-pglite.mjs
 *
 * Runs 20261219120000_chat_media_links_before_escrow.sql (and its rollback)
 * on in-process PostgreSQL (PGlite), on top of the chat contact block
 * (20261218130000 + 20261218130100), with the real contact detector
 * (20261218130200) and money-held predicate (20261002180000) from git.
 *
 *   node scripts/verify-chat-media-links-block-pglite.mjs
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
  text text NOT NULL, message_type text DEFAULT 'text', event_type text, ref_id uuid, is_pinned boolean DEFAULT false,
  media_url text, attachment_url text);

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

console.log('Before hiring (job open, no money held)');
check('a link is refused (DETAIL link)', refused(await send(C_PA, A, 'my work: https://example.com/portfolio'), 'link'));
check('a bare domain is refused', refused(await send(C_PA, A, 'see mywork.com for photos'), 'link'));
check('a photo is refused (DETAIL attachment)', refused(await send(C_PA, P, '', { media_url: PHOTO }), 'attachment'));
check('a photo with a caption is refused', refused(await send(C_PA, A, 'here is the yard', { media_url: PHOTO }), 'attachment'));
check('a legacy attachment_url is refused', refused(await send(C_PA, A, '', { attachment_url: PHOTO }), 'attachment'));
check('kinds in order: phone,email,link,attachment',
  refused(await send(C_PA, A, 'call 415-555-0123, sam@gmail.com, https://example.com', { media_url: PHOTO }), 'phone,email,link,attachment'));
check('phone still refused', refused(await send(C_PA, P, 'call me 415-555-0123'), 'phone'));
check('ordinary text passes', await send(C_PA, A, 'I can come Friday at 5, $120 total') === 'ok');
check('a blank media_url counts as none', await send(C_PA, A, 'hello', { media_url: '  ' }) === 'ok');
check('Bounty links pass', await send(C_PA, A, 'the job is at https://bountyfinder.net/b/123 and www.bountyfinder.app') === 'ok');
check('Bounty support email passes', await send(C_PA, A, 'I wrote to support@bountyfinder.app') === 'ok');
check('system row with a photo passes', await send(C_PA, P, 'Job photo', { message_type: 'system', media_url: PHOTO }) === 'ok');
check('event card with a link passes', await send(C_PA, P, 'see https://example.com', { event_type: 'job_update' }) === 'ok');
check('internal/test account is NOT exempt', refused(await send(C_SA, S, 'screenshot', { media_url: PHOTO })));
check('P+H refused while job open', refused(await send(C_PH, P, '', { media_url: PHOTO })));

console.log('Hired, but money not held');
await db.exec(`UPDATE public.bounties SET accepted_by = '${H}', status = 'in_progress' WHERE id = '${B}'`);
check('photo refused: hired, no escrow', refused(await send(C_PH, H, '', { media_url: PHOTO })));
check('link refused: hired, no escrow', refused(await send(C_PH, H, 'https://example.com')));

console.log('Hired and escrow held (v1): everything opens up');
await db.exec(`INSERT INTO public.wallet_transactions (bounty_id, type, status) VALUES ('${B}', 'escrow', 'completed')`);
check('poster -> helper photo allowed', await send(C_PH, P, 'gate code photo', { media_url: PHOTO }) === 'ok');
check('helper -> poster link allowed', await send(C_PH, H, 'parts: https://example.com/part') === 'ok');
check('helper -> poster phone allowed', await send(C_PH, H, 'call 415-555-0123') === 'ok');
check('applicant chat still refused', refused(await send(C_PA, A, '', { media_url: PHOTO })));

console.log('After the job is completed');
await db.exec(`UPDATE public.bounties SET status = 'completed' WHERE id = '${B}'`);
check('photo refused once the job is completed', refused(await send(C_PH, H, '', { media_url: PHOTO })));
await db.exec(`UPDATE public.bounties SET status = 'open', accepted_by = NULL WHERE id = '${B}'`);
await db.exec(`UPDATE public.wallet_transactions SET status = 'void'`);

console.log('Updates');
await db.exec(`INSERT INTO public.messages (conversation_id, sender_id, text) VALUES ('${C_PA}', '${P}', 'plain one')`);
check('adding a photo to an old message refused', refused(await exec(`UPDATE public.messages SET media_url = '${PHOTO}' WHERE text = 'plain one'`)));
check('editing text into a link refused', refused(await exec(`UPDATE public.messages SET text = 'https://example.com' WHERE text = 'plain one'`)));
check('pinning is untouched', await exec(`UPDATE public.messages SET is_pinned = true WHERE text = 'plain one'`) === 'ok');
check('maintenance escape works', await exec(`BEGIN; SET LOCAL bounty.allow_chat_contact = 'on';
  INSERT INTO public.messages (conversation_id, sender_id, text, media_url) VALUES ('${C_PA}', '${P}', 'x', '${PHOTO}'); COMMIT;`) === 'ok');

console.log('Grants');
const g = await db.query(`SELECT
  has_function_privilege('authenticated', 'public.fn_chat_link_present(text)', 'EXECUTE') AS a,
  has_function_privilege('anon', 'public.fn_chat_link_present(text)', 'EXECUTE') AS b`);
check('fn_chat_link_present not executable by clients', !g.rows[0].a && !g.rows[0].b, g.rows[0]);

console.log('Re-apply and rollback');
await db.exec(MEDIA_SQL);
check('migration applies twice', refused(await send(C_PA, A, '', { media_url: PHOTO })));
await db.exec(MEDIA_ROLLBACK);
check('after rollback a photo passes again', await send(C_PA, A, '', { media_url: PHOTO }) === 'ok');
check('after rollback a link passes again', await send(C_PA, A, 'https://example.com') === 'ok');
check('after rollback phone is still refused', refused(await send(C_PA, A, 'call 415-555-0123'), 'phone'));
const left = await db.query(`SELECT count(*)::int n FROM pg_proc WHERE proname = 'fn_chat_link_present'`);
check('rollback drops fn_chat_link_present', left.rows[0].n === 0, left.rows[0]);
await db.exec(MEDIA_SQL);
check('re-applies after rollback', refused(await send(C_PA, A, '', { media_url: PHOTO })));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
