#!/usr/bin/env node
/* scripts/verify-new-poster-review-hold.mjs
 *
 * Behaviour checks for 20270102090000_new_poster_listing_review_hold.sql on a
 * throwaway PostgreSQL database, driven through psql (no npm packages).
 *
 * Builds the moderation tables and the live function bodies the migration
 * depends on, shows the old behaviour (a new poster's listing at the queue
 * level stays visible), applies the migration twice (idempotency), checks the
 * hold and everything it must leave alone, then runs the rollback and checks
 * that both functions are back to production's exact text.
 *
 *   createdb review_hold_check
 *   PGURL=postgres://postgres@localhost/review_hold_check node scripts/verify-new-poster-review-hold.mjs
 *
 * The database named in PGURL is wiped (schemas public and auth are dropped).
 * Never point it at a real project.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8').replace(/\r\n/g, '\n');
const PGURL = process.env.PGURL;
if (!PGURL) {
  console.error('Set PGURL to a throwaway database (it is wiped).');
  process.exit(2);
}
if (/supabase\.(co|com)/.test(PGURL)) {
  console.error('Refusing to run against a Supabase project.');
  process.exit(2);
}

const NAME = '20270102090000_new_poster_listing_review_hold';
const migration = read(`supabase/migrations/${NAME}.sql`);
const rollback = read(`supabase/rollbacks/production/${NAME}.down.sql`);

/** One function definition, as the given migration writes it. */
function fnFrom(file, name) {
  const sql = read(`supabase/migrations/${file}.sql`);
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  if (start < 0) throw new Error(`${name} not in ${file}`);
  const end = sql.slice(start).search(/\n\$(function)?\$;/);
  const tail = sql.slice(start + end + 1).match(/^\$(function)?\$;/)[0];
  return sql.slice(start, start + end + 1) + tail + '\n';
}

function psql(sql, { tuples = true } = {}) {
  const args = [PGURL, '-v', 'ON_ERROR_STOP=1', '-X', '-q'];
  if (tuples) args.push('-tA');
  const r = spawnSync('psql', args, { input: sql, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || `psql exited ${r.status}`);
  return r.stdout.trim();
}
const one = (sql) => psql(sql);

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n       got ${JSON.stringify(detail)}`}`);
};

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const U = {
  fresh: id(1), fresh2: id(2), veteran: id(3), internal: id(4), verified: id(5),
  admin: id(6), outsider: id(7), applicant: id(8), hunter: id(9), fresh3: id(10),
  fresh4: id(11), fresh5: id(12),
};

// ---------------------------------------------------------------------------
// Schema: the columns these functions read, and production's function bodies.
// ---------------------------------------------------------------------------
const BASE = `
DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS auth CASCADE;
CREATE SCHEMA public; CREATE SCHEMA auth;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
END $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, username text, created_at timestamptz NOT NULL DEFAULT now(),
  is_internal boolean DEFAULT false, account_status text DEFAULT 'active', deleted_at timestamptz,
  stripe_identity_status text, id_verification_status text);
CREATE TABLE public.admins (id uuid PRIMARY KEY);
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT EXISTS (SELECT 1 FROM public.admins WHERE id = auth.uid()) $$;

CREATE TABLE public.bounties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), poster_id uuid, user_id uuid, accepted_by uuid,
  title text, description text, amount numeric, is_for_honor boolean DEFAULT false,
  attachments jsonb, attachments_json jsonb, status text DEFAULT 'open', is_test boolean DEFAULT false,
  payment_architecture_version integer DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.bounty_requests (bounty_id uuid, hunter_id uuid);
CREATE TABLE public.wallet_transactions (bounty_id uuid, type text, status text);
CREATE TABLE public.bounty_payments (bounty_id uuid, status text);
CREATE TABLE public.bounty_v3_funding (bounty_id uuid, state text);

CREATE TABLE public.bounty_moderation (
  bounty_id uuid PRIMARY KEY, state text NOT NULL DEFAULT 'active', signal_score numeric DEFAULT 0,
  auto_flagged boolean DEFAULT false, flagged_at timestamptz, flagged_reason text,
  resolved_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE TABLE public.moderation_signals (
  bounty_id uuid, signal_type text, severity text, weight numeric, source text, evidence jsonb,
  detected_at timestamptz, UNIQUE (bounty_id, signal_type));
CREATE TABLE public.bounty_moderation_events (
  bounty_id uuid, from_state text, to_state text, actor text, reason text, metadata jsonb,
  created_at timestamptz DEFAULT now());
CREATE TABLE public.moderation_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), alert_key text NOT NULL UNIQUE, threshold_key text NOT NULL,
  bounty_id uuid, poster_id uuid, severity text, summary text, detail jsonb, created_at timestamptz DEFAULT now());
CREATE TABLE public.moderation_alert_thresholds (
  key text PRIMARY KEY, description text NOT NULL, comparator text NOT NULL DEFAULT 'gte',
  threshold_value numeric NOT NULL, window_minutes integer,
  severity text NOT NULL DEFAULT 'high' CHECK (severity IN ('low','medium','high','critical')),
  enabled boolean NOT NULL DEFAULT true, updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now());
INSERT INTO public.moderation_alert_thresholds (key, description, threshold_value, window_minutes, severity) VALUES
  ('signal_score', 'auto-flag', 5, NULL, 'high'),
  ('new_account_value', 'new account value', 200, 1440, 'medium');
`;

// Production's bodies before the migration, as the rollback file records them.
const prodApply = rollback.match(/CREATE OR REPLACE FUNCTION public\.moderation_apply_signals[\s\S]*?\n\$function\$;\n/)[0];
const prodTrigger = rollback.match(/CREATE OR REPLACE FUNCTION public\.trg_moderation_scan_bounty[\s\S]*?\n\$function\$;\n/)[0];
const PROD_MD5 = {
  moderation_apply_signals: '91fa4c31c0003a786d8b9a6d908d79f9',
  trg_moderation_scan_bounty: '69243572c3dc017315c66b7b959c975f',
};

const DEPENDENCIES = [
  fnFrom('20261220230000_listing_scam_rules_job_pitch', 'moderation_scan_content'),
  fnFrom('20261001140000_anti_scam_distribution_gate', 'moderation_attachment_count'),
  fnFrom('20261001140000_anti_scam_distribution_gate', 'moderation_scan_attachments'),
  fnFrom('20261001140000_anti_scam_distribution_gate', 'moderation_transition_allowed'),
  fnFrom('20261001140000_anti_scam_distribution_gate', 'fn_bounty_credibility_signals'),
  fnFrom('20261220230100_hide_suspended_posters_listings', 'fn_bounty_moderation_visible'),
  prodApply,
  prodTrigger,
  `CREATE TRIGGER moderation_scan_bounty AFTER INSERT OR UPDATE OF title, description, is_for_honor, attachments, attachments_json
     ON public.bounties FOR EACH ROW EXECUTE FUNCTION public.trg_moderation_scan_bounty();`,
].join('\n');

const PEOPLE = `
INSERT INTO public.profiles (id, username, created_at, is_internal, id_verification_status) VALUES
  ('${U.fresh}',    'fresh',    now() - interval '10 minutes', false, NULL),
  ('${U.fresh2}',   'fresh2',   now() - interval '10 minutes', false, NULL),
  ('${U.fresh3}',   'fresh3',   now() - interval '10 minutes', false, NULL),
  ('${U.fresh4}',   'fresh4',   now() - interval '10 minutes', false, NULL),
  ('${U.fresh5}',   'fresh5',   now() - interval '10 minutes', false, NULL),
  ('${U.veteran}',  'veteran',  now() - interval '90 days',    false, NULL),
  ('${U.internal}', 'internal', now() - interval '10 minutes', true,  NULL),
  ('${U.verified}', 'verified', now() - interval '10 minutes', false, 'verified'),
  ('${U.admin}',    'admin',    now() - interval '90 days',    true,  NULL),
  ('${U.outsider}', 'outsider', now() - interval '90 days',    false, NULL),
  ('${U.applicant}','applicant',now() - interval '90 days',    false, NULL),
  ('${U.hunter}',   'hunter',   now() - interval '90 days',    false, NULL);
INSERT INTO public.admins VALUES ('${U.admin}');
-- The veteran has finished a job with someone else.
INSERT INTO public.bounties (poster_id, title, description, amount, status, accepted_by, created_at)
  VALUES ('${U.veteran}', 'Old job', 'Carry boxes to the curb', 40, 'completed', '${U.hunter}', now() - interval '60 days');
`;

// A listing, returning its id.
const post = (poster, title, description, amount) =>
  one(`INSERT INTO public.bounties (poster_id, title, description, amount)
       VALUES ('${poster}', $t$${title}$t$, $d$${description}$d$, ${amount}) RETURNING id;`);
const state = (b) => one(`SELECT coalesce((SELECT state FROM public.bounty_moderation WHERE bounty_id = '${b}'), 'none');`);
const visibleTo = (b, uid) =>
  one(`SELECT set_config('request.jwt.claim.sub', '${uid ?? ''}', false);
       SELECT public.fn_bounty_moderation_visible(b.id, b.poster_id, b.user_id, b.accepted_by)
       FROM public.bounties b WHERE b.id = '${b}';`).split('\n').pop() === 't';
const fnMd5 = (name) => one(`SELECT md5(pg_get_functiondef('public.${name}'::regproc));`);

const JOB_PITCH = ['Office help', 'Part-time position, reply here to start.'];  // one employment family
const EMPTY_PRICEY = ['Help me move in', '', 650];

// ---------------------------------------------------------------------------
psql(BASE);
psql(DEPENDENCIES);
psql(PEOPLE);

check('setup: production bodies loaded exactly',
  fnMd5('moderation_apply_signals') === PROD_MD5.moderation_apply_signals
  && fnMd5('trg_moderation_scan_bounty') === PROD_MD5.trg_moderation_scan_bounty);

console.log('\n-- before the migration');
{
  const b = post(U.fresh, JOB_PITCH[0], JOB_PITCH[1], 60);
  check('before: a new poster\'s listing at the queue level is only queued', state(b) === 'active', state(b));
  check('before: and stays in the feed for everyone', visibleTo(b, U.outsider) && visibleTo(b, null));
  const p = post(U.fresh, ...EMPTY_PRICEY);
  check('before: a high-value first-day listing has no signal until the sweep runs', state(p) === 'none', state(p));
  psql(`DELETE FROM public.bounties WHERE poster_id = '${U.fresh}';`);
}

console.log('\n-- migration (applied twice)');
psql(migration);
psql(migration);
check('the threshold row exists once, at the queue level, enabled',
  one(`SELECT threshold_value || '/' || enabled FROM public.moderation_alert_thresholds WHERE key = 'signal_score_new_poster';`) === '2/true');
check('helpers are not callable by app roles',
  one(`SELECT has_function_privilege('anon', 'public.fn_poster_has_track_record(uuid)', 'execute')
           OR has_function_privilege('authenticated', 'public.fn_poster_has_track_record(uuid)', 'execute')
           OR has_function_privilege('anon', 'public.moderation_scan_new_poster(uuid)', 'execute')
           OR has_function_privilege('authenticated', 'public.moderation_scan_new_poster(uuid)', 'execute');`) === 'f');

// Stands in for the push triggers (trg_bounties_notify_*): an AFTER INSERT
// trigger whose name sorts after moderation_scan_bounty records what the
// distribution gate would see when it runs.
psql(`CREATE TABLE public.push_probe (bounty_id uuid, held boolean);
      CREATE FUNCTION public.trg_probe() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO public.push_probe SELECT NEW.id, EXISTS (
          SELECT 1 FROM public.bounty_moderation m WHERE m.bounty_id = NEW.id AND m.state = 'flagged');
        RETURN NULL;
      END $$;
      CREATE TRIGGER trg_bounties_notify_radius_matched AFTER INSERT ON public.bounties
        FOR EACH ROW EXECUTE FUNCTION public.trg_probe();`);

console.log('\n-- the hold');
{
  const b = post(U.fresh, JOB_PITCH[0], JOB_PITCH[1], 60);
  check('new poster, queue-level signals: held (flagged) at insert', state(b) === 'flagged', state(b));
  check('held: hidden from another hunter and from signed-out readers', !visibleTo(b, U.outsider) && !visibleTo(b, null));
  check('held: the poster still sees it', visibleTo(b, U.fresh));
  check('held: an admin sees it', visibleTo(b, U.admin));
  psql(`INSERT INTO public.bounty_requests VALUES ('${b}', '${U.applicant}');`);
  check('held: an existing applicant keeps access', visibleTo(b, U.applicant));
  check('held: the reason says why',
    one(`SELECT flagged_reason FROM public.bounty_moderation WHERE bounty_id = '${b}';`).startsWith('Held for review (new poster): '));
  check('held: one admin alert with its own threshold key',
    one(`SELECT count(*) || ':' || max(threshold_key) FROM public.moderation_alerts WHERE bounty_id = '${b}';`) === '1:signal_score_new_poster');
  check('held: the event records the hold',
    one(`SELECT (metadata->>'review_hold') || ':' || (reason LIKE 'review hold: %') FROM public.bounty_moderation_events WHERE bounty_id = '${b}' AND to_state = 'flagged';`) === 'true:true');
  check('held: a push trigger that runs after it at insert already sees the hold',
    one(`SELECT held FROM public.push_probe WHERE bounty_id = '${b}';`) === 't');
  check('held: the listing row itself is untouched (still open)',
    one(`SELECT status FROM public.bounties WHERE id = '${b}';`) === 'open');
}
{
  const p = post(U.fresh2, ...EMPTY_PRICEY);
  check('high-value listing on the poster\'s first day: signal at write time and held', state(p) === 'flagged', state(p));
  check('the write-time signal has the sweep\'s shape',
    one(`SELECT signal_type || ':' || weight || ':' || severity FROM public.moderation_signals WHERE bounty_id = '${p}';`) === 'new_account_high_value:2:medium');
}
{
  const first = post(U.fresh3, 'Yard clean up', '', 60);
  check('clean first listing from a brand-new account: no hold, no moderation row', state(first) === 'none' && visibleTo(first, U.outsider), state(first));
  const second = post(U.fresh3, 'Yard clean up', '', 60);
  check('second listing on the account\'s first day: held at insert', state(second) === 'flagged', state(second));
}

console.log('\n-- what the hold leaves alone');
{
  const b = post(U.veteran, JOB_PITCH[0], JOB_PITCH[1], 60);
  check('poster with a completed job: same listing is only queued, stays visible', state(b) === 'active' && visibleTo(b, U.outsider), state(b));
  const p = post(U.internal, ...EMPTY_PRICEY);
  check('internal account: not held', state(p) !== 'flagged', state(p));
  const v = post(U.verified, ...EMPTY_PRICEY);
  check('ID-verified poster: not held', state(v) !== 'flagged', state(v));
  const f = post(U.veteran, 'Errand', 'Pay for my order with your card and send it to me, reply on whatsapp', 60);
  check('regular auto-flag still works, with its usual reason and key',
    state(f) === 'flagged'
    && one(`SELECT flagged_reason LIKE 'Auto-flagged: %' FROM public.bounty_moderation WHERE bounty_id = '${f}';`) === 't'
    && one(`SELECT threshold_key FROM public.moderation_alerts WHERE bounty_id = '${f}';`) === 'signal_score');
}
{
  // Money held on the listing counts as a track record.
  const b = one(`INSERT INTO public.bounties (id, poster_id, title, description, amount)
                 VALUES (gen_random_uuid(), '${U.fresh4}', 'Move boxes', 'Garage to curb', 40) RETURNING id;`);
  psql(`INSERT INTO public.wallet_transactions VALUES ('${b}', 'escrow', 'completed');
        SELECT public.moderation_apply_signals('${b}', '[{"type":"details_withheld","severity":"medium","weight":2}]'::jsonb, 'sweep');`);
  check('money held on the listing: not held', state(b) === 'active', state(b));
}

console.log('\n-- release');
{
  const b = post(U.fresh, 'Office help 2', JOB_PITCH[1], 60);
  psql(`UPDATE public.bounty_moderation SET state = 'approved', resolved_at = now() WHERE bounty_id = '${b}';`);
  check('admin approval releases it', visibleTo(b, U.outsider));
  psql(`UPDATE public.bounties SET description = description || ' ' WHERE id = '${b}';`);  // re-scan, same evidence
  psql(`SELECT public.moderation_apply_signals('${b}', public.moderation_scan_content(title, description), 'sweep') FROM public.bounties WHERE id = '${b}';`);
  check('the approval sticks when the same evidence is re-applied', state(b) === 'approved', state(b));
  psql(`UPDATE public.bounties SET description = description || ' Reply on whatsapp.' WHERE id = '${b}';`);
  check('a new kind of signal after approval holds it again', state(b) === 'flagged', state(b));
}

console.log('\n-- switch');
{
  psql(`UPDATE public.moderation_alert_thresholds SET enabled = false WHERE key = 'signal_score_new_poster';`);
  const b = post(U.fresh5, 'Office help 3', JOB_PITCH[1], 60);
  check('threshold row disabled: back to queue-only', state(b) === 'active' && visibleTo(b, U.outsider), state(b));
  psql(`UPDATE public.moderation_alert_thresholds SET enabled = true WHERE key = 'signal_score_new_poster';`);
}

console.log('\n-- rollback');
psql(rollback);
check('moderation_apply_signals is production\'s exact text again', fnMd5('moderation_apply_signals') === PROD_MD5.moderation_apply_signals);
check('trg_moderation_scan_bounty is production\'s exact text again', fnMd5('trg_moderation_scan_bounty') === PROD_MD5.trg_moderation_scan_bounty);
check('helpers and threshold row are gone',
  one(`SELECT count(*) FROM pg_proc WHERE proname IN ('fn_poster_has_track_record', 'moderation_scan_new_poster');`) === '0'
  && one(`SELECT count(*) FROM public.moderation_alert_thresholds WHERE key = 'signal_score_new_poster';`) === '0');
{
  const b = post(U.fresh2, 'Office help 4', JOB_PITCH[1], 60);
  check('after rollback: a new poster\'s queue-level listing is only queued again', state(b) === 'active', state(b));
}

// The rollback's copies of the production bodies are the recorded ones.
check('migration text: production body hashes in the rollback match the recorded ones',
  crypto.createHash('md5').update(prodApply.replace(/;\n$/, '\n')).digest('hex') === PROD_MD5.moderation_apply_signals
  && crypto.createHash('md5').update(prodTrigger.replace(/;\n$/, '\n')).digest('hex') === PROD_MD5.trg_moderation_scan_bounty);

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
