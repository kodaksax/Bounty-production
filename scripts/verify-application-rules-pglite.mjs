/* scripts/verify-application-rules-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261207120000_offer_message_rules_and_reward_changes.sql
 *
 * Builds the slice of the schema the migration touches (bounties,
 * bounty_requests, wallet_transactions, bounty_payments, bounty_v3_funding,
 * posting_policy_config, stand-in assert_account_active), mirrors Supabase's
 * default grants (new functions granted to anon + authenticated, so the
 * migration's REVOKEs are what is tested), applies the migration, then checks:
 *   - fn_application_contact_info_kinds against the SAME fixture the Jest
 *     test runs (__tests__/fixtures/application-contact-cases.json);
 *   - the 1,000-character limit and the contact trigger on every role,
 *     including service_role (the Fastify API inserts with it);
 *   - existing rows stay readable and updatable;
 *   - who may change a reward, when, and that money already taken locks it;
 *   - grants, rollback, re-apply.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-application-rules-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const NAME = '20261207120000_offer_message_rules_and_reward_changes';
const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/${NAME}.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${NAME}.down.sql`, 'utf8');
// Review fixes on top (#1078 review): detector false positives, shared funding predicate.
const FIX = '20261207190000_offer_rules_review_fixes';
const FOLLOWUP = fs.readFileSync(`${REPO}/supabase/migrations/${FIX}.sql`, 'utf8');
const FOLLOWUP_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${FIX}.down.sql`, 'utf8');
// Spelled-out phone runs ("four one zero 5 five 5 01 99"), Dec 18.
const SPELLED = '20261218130200_contact_scan_spelled_phone_runs';
const SPELLED_SQL = fs.readFileSync(`${REPO}/supabase/migrations/${SPELLED}.sql`, 'utf8');
const SPELLED_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${SPELLED}.down.sql`, 'utf8');
// Two-digit number words ("eighty", "eighty-one", "twelve") in spelled-out runs.
const TENS = '20261223120000_contact_scan_two_digit_words';
const TENS_SQL = fs.readFileSync(`${REPO}/supabase/migrations/${TENS}.sql`, 'utf8');
const TENS_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${TENS}.down.sql`, 'utf8');
// Same shape as the Dec 22 message, digits changed: "… 1 20 ninety".
const TENS_SHAPE = 'Five five five 2 three 1 20 ninety \n\nI will be expecting your text';
// Keycap emoji and other look-alike digits.
const LOOK = '20261225120000_contact_scan_lookalike_digits';
const LOOK_SQL = fs.readFileSync(`${REPO}/supabase/migrations/${LOOK}.sql`, 'utf8');
const LOOK_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${LOOK}.down.sql`, 'utf8');
const SPLIT = '20261227120000_contact_scan_split_phone';
const SPLIT_SQL = fs.readFileSync(`${REPO}/supabase/migrations/${SPLIT}.sql`, 'utf8');
const SPLIT_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${SPLIT}.down.sql`, 'utf8');
const GLUE = '20261228120000_contact_scan_glued_number_words';
const GLUE_SQL = fs.readFileSync(`${REPO}/supabase/migrations/${GLUE}.sql`, 'utf8');
const GLUE_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${GLUE}.down.sql`, 'utf8');
// Dec 28 shape: a two-digit word glued to a digit (digits made up).
const GLUE_SHAPE = 'Five five five 2 three 1fourty eighty \n\nI will be expecting';
// Spacing: line breaks and characters that draw nothing between the parts (digits made up).
const WS = '20261231120000_contact_scan_whitespace';
const WS_SQL = fs.readFileSync(`${REPO}/supabase/migrations/${WS}.sql`, 'utf8');
const WS_ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${WS}.down.sql`, 'utf8');
const WS_SHAPE = 'five five five\ntwo one two\nthree four five six';
// Dec 26 shape: nine keycap digits, "and", the last digit (digits made up).
const SPLIT_SHAPE = '2\uFE0F\u20E31\uFE0F\u20E33\uFE0F\u20E35\uFE0F\u20E35\uFE0F\u20E35\uFE0F\u20E30\uFE0F\u20E31\uFE0F\u20E32\uFE0F\u20E3 and 3\uFE0F\u20E3';
// Same shape as the Dec 24 message, digits changed: ten keycap emoji.
const KEYCAP_SHAPE = 'Reach me out ' + [...'5552310190'].map((d) => `${d}\uFE0F\u20E3`).join('');
const LA_SHAPE = 'Nine seven nine 2 seven 1 73 13 \n\nMessage me';
// The funding guard as production has it before this migration (last defined
// in 20260915061000; identical on prod 2026-12-07), so the check covers its
// offer freeze being handed to the reward guard.
const FUNDING_GUARD = (() => {
  const src = fs.readFileSync(`${REPO}/supabase/migrations/20260915061000_lock_trust_tier_after_funding.sql`, 'utf8');
  const m = src.match(/CREATE OR REPLACE FUNCTION public\.fn_bounties_enforce_funding_before_work\(\)[\s\S]*?\n\$\$;/);
  if (!m) throw new Error('funding guard definition not found');
  return m[0];
})();
const CASES = JSON.parse(fs.readFileSync(`${REPO}/__tests__/fixtures/application-contact-cases.json`, 'utf8')).cases;

const db = await PGlite.create();
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const P = '00000000-0000-0000-0000-0000000000a1';  // poster
const H = '00000000-0000-0000-0000-0000000000b1';  // hunter
const X = '00000000-0000-0000-0000-0000000000e1';  // someone else
const B_OPEN = '10000000-0000-0000-0000-000000000001';   // open, at_accept, nothing taken
const B_OFFERS = '10000000-0000-0000-0000-000000000002'; // open, a pending offer
const B_HIRED = '10000000-0000-0000-0000-000000000003';  // in progress, hunter hired
const B_ESCROW = '10000000-0000-0000-0000-000000000004'; // open, v1 at_post, escrow taken
const B_V2 = '10000000-0000-0000-0000-000000000005';     // open, v2, payment authorized
const B_V3 = '10000000-0000-0000-0000-000000000006';     // open, v3 funding row
const B_DONE = '10000000-0000-0000-0000-000000000007';   // cancelled, never hired
const B_HONOR = '10000000-0000-0000-0000-000000000008';  // open honor job
const B_REJ = '10000000-0000-0000-0000-000000000009';    // open, only a rejected offer
const B_APPLY = '10000000-0000-0000-0000-000000000010';  // open, used by the offer-message checks
const B_FAILED = '10000000-0000-0000-0000-000000000011'; // open, v2, only a FAILED payment row
const B_V1PEND = '10000000-0000-0000-0000-000000000012'; // open, v1, escrow row not completed

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid $$;

CREATE TABLE public.posting_policy_config (id boolean PRIMARY KEY DEFAULT true, minimum_amount numeric);
INSERT INTO public.posting_policy_config VALUES (true, 5);
CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, user_id uuid, poster_id uuid, accepted_by uuid, status text NOT NULL,
  amount numeric(10,2), is_for_honor boolean DEFAULT false, title text,
  funding_mode text NOT NULL DEFAULT 'at_accept', payment_architecture_version int DEFAULT 1,
  requires_id_verified boolean DEFAULT false, trust_tier text);
CREATE TABLE public.bounty_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, poster_id uuid,
  status text NOT NULL DEFAULT 'pending', message text);
CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, type text, status text);
CREATE TABLE public.bounty_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, status text);
CREATE TABLE public.bounty_v3_funding (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, state text);
CREATE FUNCTION public.assert_account_active(p uuid) RETURNS void LANGUAGE sql AS $$ SELECT $$;

-- Rows written before the rules: one long-ish message with a phone number.
INSERT INTO public.bounties (id, user_id, poster_id, accepted_by, status, amount, is_for_honor) VALUES
  ('${B_OPEN}', '${P}', '${P}', NULL, 'open', 80, false),
  ('${B_OFFERS}', '${P}', '${P}', NULL, 'open', 80, false),
  ('${B_HIRED}', '${P}', '${P}', '${H}', 'in_progress', 80, false),
  ('${B_ESCROW}', '${P}', '${P}', NULL, 'open', 80, false),
  ('${B_V2}', '${P}', '${P}', NULL, 'open', 80, false),
  ('${B_V3}', '${P}', '${P}', NULL, 'open', 80, false),
  ('${B_DONE}', '${P}', '${P}', NULL, 'cancelled', 80, false),
  ('${B_HONOR}', '${P}', '${P}', NULL, 'open', 0, true),
  ('${B_REJ}', '${P}', NULL, NULL, 'open', 80, false),
  ('${B_APPLY}', '${P}', '${P}', NULL, 'open', 40, false),
  ('${B_FAILED}', '${P}', '${P}', NULL, 'open', 50, false),
  ('${B_V1PEND}', '${P}', '${P}', NULL, 'open', 50, false);
INSERT INTO public.bounty_requests (id, bounty_id, hunter_id, poster_id, status, message) VALUES
  ('20000000-0000-0000-0000-000000000001', '${B_OFFERS}', '${H}', '${P}', 'pending', 'Old offer: call 443-547-5892'),
  ('20000000-0000-0000-0000-000000000002', '${B_HIRED}', '${H}', '${P}', 'accepted', 'Hired offer'),
  ('20000000-0000-0000-0000-000000000003', '${B_REJ}', '${H}', '${P}', 'rejected', NULL);
INSERT INTO public.wallet_transactions (bounty_id, type, status) VALUES
  ('${B_ESCROW}', 'escrow', 'completed'), ('${B_HIRED}', 'escrow', 'completed');
INSERT INTO public.bounty_payments (bounty_id, status) VALUES ('${B_V2}', 'authorized'), ('${B_FAILED}', 'failed');
INSERT INTO public.wallet_transactions (bounty_id, type, status) VALUES ('${B_V1PEND}', 'escrow', 'pending');
UPDATE public.bounties SET payment_architecture_version = 2, funding_mode = 'at_post' WHERE id = '${B_FAILED}';
INSERT INTO public.bounty_v3_funding (bounty_id, state) VALUES ('${B_V3}', 'authorized');
UPDATE public.bounties SET funding_mode = 'at_post' WHERE id = '${B_ESCROW}';
UPDATE public.bounties SET payment_architecture_version = 2, funding_mode = 'at_post' WHERE id = '${B_V2}';
UPDATE public.bounties SET payment_architecture_version = 3 WHERE id = '${B_V3}';
`);
await db.exec(FUNDING_GUARD);
await db.exec(`CREATE TRIGGER trg_bounties_enforce_funding_before_work BEFORE UPDATE ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.fn_bounties_enforce_funding_before_work();`);

async function fn(sql, params = []) {
  const r = await db.query(sql, params);
  return r.rows[0] ? Object.values(r.rows[0])[0] : undefined;
}
async function asRole(role, uid, sql, params = []) {
  await db.exec('BEGIN');
  try {
    await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(uid ? { sub: uid, role } : { role })]);
    await db.exec(`SET LOCAL ROLE ${role}`);
    const r = await db.query(sql, params);
    await db.exec('COMMIT');
    return { rows: r.rows, value: r.rows[0] ? Object.values(r.rows[0])[0] : undefined };
  } catch (e) {
    await db.exec('ROLLBACK');
    return { error: e.code ?? e.message, message: e.message, detail: e.detail };
  }
}
const amountOf = (id) => fn(`SELECT amount::float FROM public.bounties WHERE id = $1`, [id]);
const apply = (role, uid, bounty, message) =>
  asRole(role, uid, `INSERT INTO public.bounty_requests (bounty_id, hunter_id, poster_id, message) VALUES ($1, $2, $3, $4) RETURNING id`,
    [bounty, uid ?? H, P, message]);

console.log('\nBefore the migration (production today)');
let before = await asRole('service_role', null, `UPDATE public.bounties SET amount = 100 WHERE id = $1`, [B_OFFERS]);
check('raising a job someone offered on is refused: bounty_amount_locked_by_applications', /locked_by_applications/.test(before.message ?? ''), before);
before = await asRole('service_role', null, `UPDATE public.bounties SET amount = 60 WHERE id = $1`, [B_REJ]);
check('so is lowering one whose only offer was turned down', /locked_by_applications/.test(before.message ?? ''), before);

// ── Apply ──────────────────────────────────────────────────────────────────
await db.exec(MIGRATION);
await db.exec(FOLLOWUP);
await db.exec(SPELLED_SQL);
await db.exec(TENS_SQL);
await db.exec(LOOK_SQL);
await db.exec(SPLIT_SQL);
await db.exec(GLUE_SQL);
await db.exec(WS_SQL);
console.log('\nMigration + review fixes + spelled-out runs + two-digit words + look-alike digits + split numbers + glued number words + spacing applied');

console.log('\nContact detection: same fixture as the Jest test');
for (const c of CASES) {
  const kinds = await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [c.text]);
  check(`${JSON.stringify(c.text)} -> ${JSON.stringify(c.kinds)}`, JSON.stringify(kinds) === JSON.stringify(c.kinds), kinds);
}
check('NULL -> []', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds(NULL)`)) === '[]');

console.log('\nOffer messages');
let r = await apply('service_role', H, B_APPLY, 'a'.repeat(1000));
check('1,000 characters accepted', !!r.value, r);
await db.exec(`DELETE FROM public.bounty_requests WHERE bounty_id = '${B_APPLY}'`);
r = await apply('service_role', H, B_APPLY, 'a'.repeat(1001));
check('1,001 characters refused by bounty_requests_message_length', r.error === '23514' && /bounty_requests_message_length/.test(r.message), r);
r = await apply('service_role', H, B_APPLY, 'Text me 443-547-5892');
check('phone refused (service_role too)', r.error === '23514' && r.message === 'application_message_contact_info' && r.detail === 'phone', r);
r = await apply('authenticated', H, B_APPLY, 'name@example.com or www.example.com');
check('email + link refused for a hunter, kinds in DETAIL', r.error === '23514' && r.detail === 'email,link', r);
r = await apply('authenticated', H, B_APPLY, 'I can do the $218 repair with my 14-foot trailer.');
check('prices and measurements accepted', !!r.value, r);
const newId = r.value;
r = await apply('authenticated', X, B_APPLY, null);
check('no message accepted', !!r.value, r);
r = await asRole('service_role', null, `UPDATE public.bounty_requests SET message = 'call 4435475892' WHERE id = $1`, [newId]);
check('editing a message into contact details is refused', r.error === '23514', r);
r = await asRole('service_role', null, `UPDATE public.bounty_requests SET status = 'rejected' WHERE id = '20000000-0000-0000-0000-000000000001'`);
check('an existing row with a phone number still updates (status)', !r.error, r);
r = await asRole('service_role', null, `SELECT message FROM public.bounty_requests WHERE id = '20000000-0000-0000-0000-000000000001'`);
check('and is still readable, unchanged', r.value === 'Old offer: call 443-547-5892', r);
await db.exec(`UPDATE public.bounty_requests SET status = 'pending' WHERE id = '20000000-0000-0000-0000-000000000001'`);

console.log('\nReward status');
const status = (uid, b) => asRole('authenticated', uid, `SELECT public.rpc_bounty_reward_status($1)`, [b]);
r = await status(P, B_OPEN);
check('open, unfunded, no offers: raise and lower', r.value?.can_raise === true && r.value?.can_lower === true && r.value?.locked_reason === null, r);
r = await status(P, B_OFFERS);
check('pending offer: raise only', r.value?.can_raise === true && r.value?.can_lower === false && r.value?.pending_offers === 1, r);
r = await status(P, B_HIRED);
check('hired: locked (hired)', r.value?.locked_reason === 'hired' && r.value?.can_raise === false, r);
for (const [b, label] of [[B_ESCROW, 'v1 escrow'], [B_V2, 'v2 payment'], [B_V3, 'v3 funding']]) {
  r = await status(P, b);
  check(`${label}: locked (funds_held)`, r.value?.locked_reason === 'funds_held', r);
}
for (const [b, label] of [[B_FAILED, 'v2 with only a failed payment'], [B_V1PEND, 'v1 escrow row not completed']]) {
  r = await status(P, b);
  check(`${label}: NOT locked (no money taken)`, r.value?.locked_reason === null && r.value?.can_lower === true, r);
}
r = await asRole('authenticated', P, `SELECT public.rpc_set_bounty_reward($1, 40, 50)`, [B_FAILED]);
check('...and its reward changes (funding guard agrees: no money taken)', !r.error && (await amountOf(B_FAILED)) === 40, r);
r = await status(P, B_DONE);
check('cancelled: locked (not_open)', r.value?.locked_reason === 'not_open', r);
r = await status(P, B_HONOR);
check('honor job: locked (honor)', r.value?.locked_reason === 'honor', r);
r = await status(P, B_REJ);
check('legacy user_id owner, only a rejected offer: raise and lower', r.value?.can_lower === true, r);
r = await asRole('authenticated', P, `SELECT public.rpc_set_bounty_reward($1, 60, 80)`, [B_REJ]);
check('only a turned-down offer: lowering passes BOTH guards now', !r.error && (await amountOf(B_REJ)) === 60, r);
r = await status(X, B_OPEN);
check('someone else: refused 42501', r.error === '42501', r);
r = await asRole('anon', null, `SELECT public.rpc_bounty_reward_status($1)`, [B_OPEN]);
check('anon: refused 42501', r.error === '42501', r);

console.log('\nChanging the reward');
const setReward = (uid, b, amount, expected = null) =>
  asRole('authenticated', uid, `SELECT public.rpc_set_bounty_reward($1, $2, $3)`, [b, amount, expected]);
r = await setReward(P, B_OPEN, 95, 80);
check('raise 80 -> 95', r.value?.amount == 95 && r.value?.previous_amount == 80 && r.value?.changed === true && (await amountOf(B_OPEN)) === 95, r);
r = await setReward(P, B_OPEN, 60, 95);
check('lower 95 -> 60 (no offers)', (await amountOf(B_OPEN)) === 60, r);
r = await setReward(P, B_OPEN, 70, 95);
check('stale screen (expected 95, is 60): bounty_reward_changed_elsewhere', /changed_elsewhere/.test(r.message ?? '') && (await amountOf(B_OPEN)) === 60, r);
r = await setReward(P, B_OPEN, 4.99);
check('under the $5 minimum: refused', /below_minimum/.test(r.message ?? '') && r.detail === '5', r);
for (const bad of [0, -5, 10.005, 10001]) {
  r = await setReward(P, B_OPEN, bad);
  check(`invalid amount ${bad}: refused`, /bounty_reward_invalid/.test(r.message ?? ''), r);
}
r = await setReward(P, B_OPEN, 60);
check('same amount: changed false', r.value?.changed === false, r);
r = await setReward(X, B_OPEN, 500);
check('someone else: refused 42501, unchanged', r.error === '42501' && (await amountOf(B_OPEN)) === 60, r);
r = await setReward(P, B_OFFERS, 100);
check('raise with a pending offer: allowed', (await amountOf(B_OFFERS)) === 100, r);
r = await setReward(P, B_OFFERS, 90);
check('lower with a pending offer: refused lower_with_offers', r.detail === 'lower_with_offers' && (await amountOf(B_OFFERS)) === 100, r);
r = await setReward(P, B_HIRED, 200);
check('after hiring: refused hired, payout unchanged', r.detail === 'hired' && (await amountOf(B_HIRED)) === 80, r);
for (const b of [B_ESCROW, B_V2, B_V3]) {
  r = await setReward(P, b, 120);
  check(`money already taken (${b.slice(-1)}): refused funds_held`, r.detail === 'funds_held' && (await amountOf(b)) === 80, r);
}
r = await setReward(P, B_HONOR, 20);
check('honor job: refused', /honor/.test(r.message ?? ''), r);

console.log('\nThe guard catches every other way of writing amount');
r = await asRole('service_role', null, `UPDATE public.bounties SET amount = 500 WHERE id = $1`, [B_HIRED]);
check('service_role (Fastify PATCH) cannot change a hired job', r.error === '23514' && (await amountOf(B_HIRED)) === 80, r);
r = await asRole('authenticated', P, `UPDATE public.bounties SET amount = 50 WHERE id = $1`, [B_OFFERS]);
check('direct update cannot lower under a pending offer', r.error === '23514', r);
r = await asRole('authenticated', P, `UPDATE public.bounties SET is_for_honor = true, amount = 0 WHERE id = $1`, [B_OFFERS]);
check('switching to honor under a pending offer is lowering: refused', r.error === '23514', r);
r = await asRole('service_role', null, `UPDATE public.bounties SET amount = 1 WHERE id = $1`, [B_ESCROW]);
check('service_role cannot change a funded-at-post job', r.error === '23514', r);
r = await asRole('service_role', null, `UPDATE public.bounties SET title = 'New title' WHERE id = $1`, [B_HIRED]);
check('other columns of a hired job still update', !r.error, r);
r = await asRole('service_role', null, `UPDATE public.bounties SET status = 'in_progress', accepted_by = $2 WHERE id = $1`, [B_ESCROW, H]);
check('hiring a funded job (status + accepted_by, amount untouched) is not blocked', !r.error, r);
await db.exec(`UPDATE public.bounties SET status = 'open', accepted_by = NULL WHERE id = '${B_ESCROW}'`);
r = await asRole('service_role', null, `UPDATE public.bounties SET status = 'in_progress', accepted_by = $2 WHERE id = $1`, [B_OPEN, H]);
check('the funding guard still refuses work on an unfunded job (bounty_not_funded)', /bounty_not_funded/.test(r.message ?? ''), r);
await db.exec(`BEGIN; SET LOCAL bounty.allow_reward_change = 'on'; UPDATE public.bounties SET amount = 81 WHERE id = '${B_DONE}'; COMMIT;`);
check('maintenance override passes the reward guard (ended, unfunded job)', (await amountOf(B_DONE)) === 81);
let overrideErr = null;
try {
  await db.exec(`BEGIN; SET LOCAL bounty.allow_reward_change = 'on'; UPDATE public.bounties SET amount = 81 WHERE id = '${B_HIRED}'; COMMIT;`);
} catch (e) {
  overrideErr = e.message;
  await db.exec('ROLLBACK');
}
check('…but never the escrow freeze: a funded job keeps its amount', /bounty_amount_locked_by_escrow/.test(overrideErr ?? '') && (await amountOf(B_HIRED)) === 80, overrideErr);

console.log('\nGrants');
for (const [f, args] of [
  ['fn_application_contact_info_kinds($1)', ['x']],
  ['fn_bounty_reward_block_reason($1, $2, $3)', [B_OPEN, 1, false]],
]) {
  for (const role of ['anon', 'authenticated']) {
    r = await asRole(role, role === 'authenticated' ? P : null, `SELECT public.${f}`, args);
    check(`${role} cannot call ${f.split('(')[0]}`, r.error === '42501', r);
  }
}
r = await asRole('anon', null, `SELECT public.rpc_set_bounty_reward($1, 10, NULL)`, [B_OPEN]);
check('anon cannot call rpc_set_bounty_reward', r.error === '42501', r);

console.log('\nRollback and re-apply');
await db.exec(WS_ROLLBACK);
check('spacing rollback restores the glued-word detector (misses the multi-line shape again)', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [WS_SHAPE])) === '[]');
check('...and still catches the Dec 28 shape', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [GLUE_SHAPE])) === '["phone"]');
await db.exec(WS_SQL);
await db.exec(WS_SQL);
check('spacing migration applies twice', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [WS_SHAPE])) === '["phone"]');
await db.exec(WS_ROLLBACK);
await db.exec(GLUE_ROLLBACK);
check('glued-word rollback restores the split-number detector (misses the Dec 28 shape again)', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [GLUE_SHAPE])) === '[]');
check('...and still catches the Dec 26 shape', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [SPLIT_SHAPE])) === '["phone"]');
await db.exec(GLUE_SQL);
await db.exec(GLUE_SQL);
check('glued-word migration applies twice', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [GLUE_SHAPE])) === '["phone"]');
r = await asRole('authenticated', P, `SELECT public.fn_application_contact_info_kinds('x')`);
check('authenticated cannot call the detector after the glued-word version', r.error === '42501', r);
await db.exec(GLUE_ROLLBACK);
await db.exec(SPLIT_ROLLBACK);
check('split-number rollback restores the look-alike detector (misses the Dec 26 shape again)', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [SPLIT_SHAPE])) === '[]');
check('...and still catches the Dec 24 shape', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [KEYCAP_SHAPE])) === '["phone"]');
await db.exec(SPLIT_SQL);
await db.exec(SPLIT_SQL);
check('split-number migration applies twice', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [SPLIT_SHAPE])) === '["phone"]');
r = await asRole('authenticated', P, `SELECT public.fn_application_contact_info_kinds('x')`);
check('authenticated cannot call the detector after the split-number version', r.error === '42501', r);
await db.exec(SPLIT_ROLLBACK);
await db.exec(LOOK_ROLLBACK);
check('look-alike rollback restores the two-digit detector (misses the Dec 24 shape again)', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [KEYCAP_SHAPE])) === '[]');
check('...and still catches the Dec 22 shape', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [TENS_SHAPE])) === '["phone"]');
await db.exec(LOOK_SQL);
await db.exec(LOOK_SQL);
check('look-alike migration applies twice', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [KEYCAP_SHAPE])) === '["phone"]');
r = await asRole('authenticated', P, `SELECT public.fn_application_contact_info_kinds('x')`);
check('authenticated cannot call the detector after the look-alike version', r.error === '42501', r);
await db.exec(LOOK_ROLLBACK);
await db.exec(TENS_ROLLBACK);
check('two-digit rollback restores the spelled-run detector (misses the Dec 22 shape again)', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [TENS_SHAPE])) === '[]');
check('...and still catches the Dec 17 shape', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [LA_SHAPE])) === '["phone"]');
await db.exec(TENS_SQL);
await db.exec(TENS_SQL);
check('two-digit migration applies twice', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [TENS_SHAPE])) === '["phone"]');
r = await asRole('authenticated', P, `SELECT public.fn_application_contact_info_kinds('x')`);
check('authenticated cannot call the detector after the two-digit version', r.error === '42501', r);
await db.exec(TENS_ROLLBACK);
await db.exec(SPELLED_ROLLBACK);
check('spelled-run rollback restores the review-fix detector (misses the LA shape again)', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [LA_SHAPE])) === '[]');
check('...and keeps its other rules', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds('ASP.NET')`)) === '[]');
await db.exec(SPELLED_SQL);
await db.exec(SPELLED_SQL);
check('spelled-run migration applies twice', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds($1)`, [LA_SHAPE])) === '["phone"]');
r = await asRole('authenticated', P, `SELECT public.fn_application_contact_info_kinds('x')`);
check('authenticated still cannot call the detector after it is re-created', r.error === '42501', r);
r = await asRole('authenticated', P, `SELECT public.fn_bounty_funding_taken($1, 1)`, [B_ESCROW]);
check('authenticated cannot call fn_bounty_funding_taken', r.error === '42501', r);
await db.exec(FOLLOWUP_ROLLBACK);
check('review-fix rollback drops the helper', (await fn(`SELECT count(*)::int FROM pg_proc WHERE proname = 'fn_bounty_funding_taken'`)) === 0);
check('...and restores the first version of the detector', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds('I know .NET well')`)) === '["link"]');
await db.exec(ROLLBACK);
const leftovers = await fn(`SELECT count(*)::int FROM pg_proc WHERE proname IN ('fn_application_contact_info_kinds','fn_bounty_requests_message_rules','fn_bounty_reward_block_reason','fn_bounties_guard_reward_change','rpc_bounty_reward_status','rpc_set_bounty_reward')`);
const cons = await fn(`SELECT count(*)::int FROM pg_constraint WHERE conname = 'bounty_requests_message_length'`);
check('rollback removes every function and the CHECK', leftovers === 0 && cons === 0, { leftovers, cons });
check('rollback keeps every row', (await fn(`SELECT count(*)::int FROM public.bounty_requests`)) === 5);
r = await asRole('service_role', null, `UPDATE public.bounties SET amount = 120 WHERE id = $1`, [B_OFFERS]);
check('rollback restores the offer freeze', /locked_by_applications/.test(r.message ?? ''), r);
await db.exec(MIGRATION);
await db.exec(FOLLOWUP);
r = await apply('service_role', X, B_OPEN, 'www.example.com');
check('migrations re-apply after rollback', r.error === '23514', r);
await db.exec(MIGRATION);
await db.exec(FOLLOWUP);
check('both apply twice: review fixes still in force', JSON.stringify(await fn(`SELECT public.fn_application_contact_info_kinds('ASP.NET')`)) === '[]');
check('migration applies twice (idempotent)', (await fn(`SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE 'a01_%'`)) === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
