/* scripts/verify-offer-not-chosen-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261128200000_notify_offers_not_chosen.sql
 *
 * The functions around it are the bodies live on staging on 2026-11-28:
 * fn_accept_bounty_request, handle_bounty_request_notification and SBA-09's
 * fn_hold_hunter_closure_notice. Escrow is a stub that can be told to fail.
 *
 * Runs the same assertions twice: on the rollback's function (what staging
 * runs today), where they must FAIL, then on the migration, where they must
 * all pass.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-offer-not-chosen-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const NAME = '20261128200000_notify_offers_not_chosen';
const MIGRATION = fs.readFileSync(`${REPO}/supabase/migrations/${NAME}.sql`, 'utf8');
const ROLLBACK = fs.readFileSync(`${REPO}/supabase/rollbacks/production/${NAME}.down.sql`, 'utf8');

const POSTER = '00000000-0000-0000-0000-0000000000a1';
const NAMELESS = '00000000-0000-0000-0000-0000000000a2';
const H = {
  13: '00000000-0000-0000-0000-000000000013',
  14: '00000000-0000-0000-0000-000000000014',
  15: '00000000-0000-0000-0000-000000000015',
  16: '00000000-0000-0000-0000-000000000016',
};

/** notifications_type_check as 20261027120000_bounty_proof_pages.sql leaves it. */
const REPO_TYPES = [
  'application', 'acceptance', 'completion', 'payment', 'message', 'follow',
  'cancellation_request', 'cancellation_accepted', 'cancellation_rejected',
  'dispute_created', 'dispute_resolved', 'workflow_dispute_created',
  'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed',
  'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated',
  'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled',
  'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed',
  'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled',
  'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge',
  'application_pending_reminder', 'application_expired', 'rating_reminder',
  'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter',
  'bounty_location_nudge', 'application_closure_digest',
  'proof_consent_request',
];

const SCHEMA = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;

CREATE TYPE public.request_status_enum AS ENUM ('pending', 'accepted', 'rejected');
CREATE TYPE public.bounty_status_enum AS ENUM ('open', 'in_progress', 'completed', 'cancelled', 'archived');

CREATE TABLE public.profiles (id uuid PRIMARY KEY, username text);
CREATE TABLE public.bounties (
  id uuid PRIMARY KEY, title text, poster_id uuid, user_id uuid,
  status public.bounty_status_enum NOT NULL DEFAULT 'open',
  accepted_request_id uuid, accepted_by uuid, updated_at timestamptz,
  fail_escrow boolean NOT NULL DEFAULT false
);
CREATE TABLE public.bounty_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid, hunter_id uuid, poster_id uuid,
  status public.request_status_enum DEFAULT 'pending', rejection_source text, rejected_at timestamptz,
  updated_at timestamptz, UNIQUE (bounty_id, hunter_id)
);
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, type text, category text,
  title text, body text, data jsonb, read boolean DEFAULT false, count integer DEFAULT 1,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['application'::text, 'acceptance'::text,
    'update'::text, 'application_expired'::text, 'application_bounty_closed'::text, 'application_closure_digest'::text]))
);
CREATE TABLE public.notifications_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipients jsonb, title text, body text, data jsonb,
  bounty_id text, status text DEFAULT 'pending', created_at timestamptz DEFAULT now()
);
CREATE TABLE public.notification_channel_preferences (user_id uuid, category text, channel text, enabled boolean);
CREATE TABLE public.hunter_closure_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), hunter_id uuid, notification_type text, reason text,
  request_id uuid, bounty_id uuid, bounty_title text, title text, body text, data jsonb, notification_id uuid
);
CREATE UNIQUE INDEX hunter_closure_items_request ON public.hunter_closure_items (hunter_id, request_id) WHERE request_id IS NOT NULL;

CREATE FUNCTION public.assert_account_active(u uuid) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE FUNCTION public.fn_reserve_escrow_for_acceptance(b public.bounties) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF b.fail_escrow THEN RAISE EXCEPTION 'insufficient_funds_for_escrow'; END IF; END $$;
CREATE FUNCTION public.enqueue_bundled_notification(jsonb, text, integer, text, text, jsonb, text)
  RETURNS void LANGUAGE sql AS $$ SELECT $$;
`;

// ── Live on staging, 2026-11-28 ──────────────────────────────────────────────
const LIVE = `
CREATE OR REPLACE FUNCTION public.fn_accept_bounty_request(p_request_id text)
 RETURNS TABLE(bounty json, accepted_request json)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE
  req_row         RECORD;
  bounty_row      public.bounties%ROWTYPE;
  updated_bounty  RECORD;
  updated_request RECORD;
  v_request_id    uuid := p_request_id::uuid;
BEGIN
  SELECT * INTO req_row FROM public.bounty_requests WHERE id = v_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'request_not_found'; END IF;
  IF req_row.status IS NULL OR req_row.status::text <> 'pending' THEN RAISE EXCEPTION 'request_not_pending'; END IF;
  SELECT * INTO bounty_row FROM public.bounties WHERE id = req_row.bounty_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'bounty_not_found'; END IF;
  IF auth.role() = 'authenticated' THEN
    IF bounty_row.poster_id IS NULL OR bounty_row.poster_id <> auth.uid() THEN
      RAISE EXCEPTION 'Only the bounty poster can accept a request' USING ERRCODE = '42501';
    END IF;
    PERFORM public.assert_account_active(auth.uid());
  END IF;
  IF bounty_row.status IS NULL OR bounty_row.status::text <> 'open' THEN RAISE EXCEPTION 'bounty_not_open'; END IF;
  PERFORM public.fn_reserve_escrow_for_acceptance(bounty_row);
  UPDATE public.bounties
  SET status = 'in_progress', accepted_request_id = v_request_id, accepted_by = req_row.hunter_id, updated_at = now()
  WHERE id = bounty_row.id;
  UPDATE public.bounty_requests SET status = 'accepted', updated_at = now() WHERE id = v_request_id;
  UPDATE public.bounty_requests SET status = 'rejected', updated_at = now()
  WHERE bounty_id = bounty_row.id AND id <> v_request_id AND status::text = 'pending';
  SELECT * INTO updated_bounty  FROM public.bounties        WHERE id = bounty_row.id;
  SELECT * INTO updated_request FROM public.bounty_requests WHERE id = v_request_id;
  RETURN QUERY SELECT row_to_json(updated_bounty), row_to_json(updated_request);
EXCEPTION WHEN others THEN RAISE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.handle_bounty_request_notification()
 RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
DECLARE b_title text;
BEGIN
  SELECT title INTO b_title FROM public.bounties WHERE id = NEW.bounty_id;
  IF (TG_OP = 'INSERT') THEN
    PERFORM public.enqueue_bundled_notification(jsonb_build_array(NEW.poster_id), 'application:' || NEW.bounty_id::text, 600,
      'New Bounty Application', 'Someone applied to your bounty: ' || COALESCE(b_title, 'Bounty'),
      jsonb_build_object('bounty_id', NEW.bounty_id, 'hunter_id', NEW.hunter_id, 'request_id', NEW.id, 'type', 'application'),
      NEW.bounty_id::text);
  END IF;
  IF (TG_OP = 'UPDATE' AND OLD.status = 'pending' AND NEW.status = 'accepted') THEN
    INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
    VALUES (jsonb_build_array(NEW.hunter_id), 'Bounty Accepted!',
      'Your application for "' || COALESCE(b_title, 'Bounty') || '" was accepted',
      jsonb_build_object('bounty_id', NEW.bounty_id, 'request_id', NEW.id, 'type', 'acceptance'), NEW.bounty_id::text);
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_hold_hunter_closure_notice()
 RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_type text := NEW.data ->> 'type'; v_hunter uuid; v_bounty uuid; v_request uuid; v_title text; v_item uuid; v_notif uuid;
BEGIN
  IF v_type IS NULL OR v_type NOT IN ('application_expired', 'application_bounty_closed') THEN RETURN NEW; END IF;
  IF jsonb_typeof(NEW.recipients) IS DISTINCT FROM 'array' OR jsonb_array_length(NEW.recipients) <> 1 THEN RETURN NEW; END IF;
  BEGIN
    v_hunter  := (NEW.recipients ->> 0)::uuid;
    v_bounty  := NULLIF(NEW.data ->> 'bountyId', '')::uuid;
    v_request := COALESCE(NULLIF(NEW.data ->> 'applicationId', ''), NULLIF(NEW.data ->> 'requestId', ''))::uuid;
    SELECT b.title INTO v_title FROM public.bounties b WHERE b.id = v_bounty;
    INSERT INTO public.hunter_closure_items (hunter_id, notification_type, reason, request_id, bounty_id, bounty_title, title, body, data)
    VALUES (v_hunter, v_type, NEW.data ->> 'reason', v_request, v_bounty, v_title, COALESCE(NEW.title, ''), COALESCE(NEW.body, ''), NEW.data)
    ON CONFLICT (hunter_id, request_id) WHERE request_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_item;
    IF v_item IS NULL THEN RETURN NULL; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.notification_channel_preferences p
      WHERE p.user_id = v_hunter AND p.category = 'marketplace' AND p.channel = 'in_app' AND p.enabled = false) THEN
      INSERT INTO public.notifications (user_id, type, category, title, body, data, read, count)
      VALUES (v_hunter, v_type, 'marketplace', COALESCE(NEW.title, ''), COALESCE(NEW.body, ''),
        (NEW.data - 'requestId') || jsonb_build_object('heldForDigest', true, 'closureItemId', v_item), true, 1)
      RETURNING id INTO v_notif;
      UPDATE public.hunter_closure_items SET notification_id = v_notif WHERE id = v_item;
    END IF;
    RETURN NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'fn_hold_hunter_closure_notice: sending % to % immediately after error: %', v_type, NEW.recipients, SQLERRM;
    RETURN NEW;
  END;
END;
$function$;

CREATE TRIGGER aa_hold_hunter_closure_notices BEFORE INSERT ON public.notifications_outbox FOR EACH ROW
  WHEN (((new.data ->> 'type'::text) = ANY (ARRAY['application_expired'::text, 'application_bounty_closed'::text])))
  EXECUTE FUNCTION public.fn_hold_hunter_closure_notice();
CREATE TRIGGER trg_bounty_request_notification AFTER INSERT OR UPDATE ON public.bounty_requests
  FOR EACH ROW EXECUTE FUNCTION public.handle_bounty_request_notification();
`;

const TRIGGER = `
CREATE TRIGGER trg_bounties_reject_pending_requests_on_close AFTER UPDATE OF status ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.fn_reject_pending_requests_on_bounty_close();
`;

async function freshDb() {
  const db = await PGlite.create();
  await db.exec(SCHEMA);
  await db.exec(LIVE);
  await db.exec(ROLLBACK); // today's fn_reject_pending_requests_on_bounty_close
  await db.exec(TRIGGER);
  await db.exec(`INSERT INTO public.profiles VALUES ('${POSTER}', 'Lee'), ('${NAMELESS}', NULL),
    ('${H[13]}', 'shoal_hunter_13'), ('${H[14]}', 'shoal_hunter_14'), ('${H[15]}', 'shoal_hunter_15'), ('${H[16]}', 'shoal_hunter_16')`);
  return db;
}

let jobN = 0;
/** A job with offers from `hunters`; returns { bounty, requests: {hunterKey: requestId} }. */
async function job(db, { title = 'Rake leaves in my front yard', poster = POSTER, hunters = [13, 14, 15], failEscrow = false } = {}) {
  jobN++;
  const bounty = `20000000-0000-0000-0000-${String(jobN).padStart(12, '0')}`;
  await db.query(`INSERT INTO public.bounties (id, title, poster_id, user_id, fail_escrow) VALUES ($1, $2, $3, $3, $4)`, [bounty, title, poster, failEscrow]);
  const requests = {};
  for (const h of hunters) {
    const { rows } = await db.query(
      `INSERT INTO public.bounty_requests (bounty_id, hunter_id, poster_id) VALUES ($1, $2, $3) RETURNING id`, [bounty, H[h], poster]);
    requests[h] = rows[0].id;
  }
  return { bounty, requests };
}

async function hire(db, requestId) {
  try {
    await db.query(`SELECT * FROM public.fn_accept_bounty_request($1)`, [requestId]);
    return 'ok';
  } catch (e) {
    return e.message;
  }
}

async function notChosen(db, bounty) {
  const inApp = (await db.query(
    `SELECT user_id, title, body, read, data FROM public.notifications WHERE type = 'offer_not_chosen' AND data->>'bountyId' = $1`, [bounty])).rows;
  const push = (await db.query(
    `SELECT recipients->>0 AS user_id, data FROM public.notifications_outbox WHERE data->>'type' = 'offer_not_chosen' AND bounty_id = $1`, [bounty])).rows;
  const count = (rows, h) => rows.filter((r) => r.user_id === H[h]).length;
  return { inApp, push, count };
}

async function run(phase) {
  const db = await freshDb();
  if (phase === 'migration') await db.exec(MIGRATION);
  const results = [];
  const check = (name, cond, detail) => results.push({ name, ok: !!cond, detail });

  // 1. Three offers and one withdrawn; the poster chooses 14.
  const a = await job(db, { hunters: [13, 14, 15, 16] });
  await db.query(`DELETE FROM public.bounty_requests WHERE id = $1`, [a.requests[16]]); // withdrawn
  check('the hire goes through', (await hire(db, a.requests[14])) === 'ok');
  let n = await notChosen(db, a.bounty);
  check('13 and 15 each get exactly one in-app notice', n.count(n.inApp, 13) === 1 && n.count(n.inApp, 15) === 1, n.inApp.map((r) => r.user_id));
  check('13 and 15 each get exactly one push', n.count(n.push, 13) === 1 && n.count(n.push, 15) === 1, n.push.map((r) => r.user_id));
  check('the chosen helper (14) gets neither', n.count(n.inApp, 14) === 0 && n.count(n.push, 14) === 0);
  check('the withdrawn offer (16) gets neither', n.count(n.inApp, 16) === 0 && n.count(n.push, 16) === 0);
  const row = n.inApp[0];
  check('copy: job title, then the sentence', row?.title === 'Rake leaves in my front yard' &&
    row?.body === "Lee chose someone else for 'Rake leaves in my front yard'. Your offer is closed.", row);
  check('the in-app row is unread', n.inApp.length > 0 && n.inApp.every((r) => r.read === false));
  check('the push skips the in-app row (already written)', n.push.length > 0 && n.push.every((r) => r.data.skipInApp === true));
  check('the notice opens the job and carries no requestId', !!row && row.data.bountyId === a.bounty && !('requestId' in row.data));
  const chosen = (await db.query(`SELECT status::text, rejection_source FROM public.bounty_requests WHERE id = $1`, [a.requests[14]])).rows[0];
  check('the chosen offer is accepted and was never closed', chosen.status === 'accepted' && chosen.rejection_source === null, chosen);
  const items14 = (await db.query(`SELECT count(*)::int c FROM public.hunter_closure_items WHERE hunter_id = $1`, [H[14]])).rows[0].c;
  check('the chosen helper is not in the closure digest', items14 === 0, items14);
  const closedRows = (await db.query(`SELECT count(*)::int c FROM public.notifications WHERE type = 'application_bounty_closed' AND data->>'bountyId' = $1`, [a.bounty])).rows[0].c;
  check('no "Application no longer available" row on a hire', closedRows === 0, closedRows);
  // A side effect: with its offer still pending, the RPC's pending -> accepted
  // now fires handle_bounty_request_notification's acceptance notice again.
  const accepted14 = (await db.query(`SELECT title, body FROM public.notifications_outbox WHERE data->>'type' = 'acceptance' AND recipients->>0 = $1 AND bounty_id = $2`, [H[14], a.bounty])).rows;
  check('the chosen helper gets the acceptance notice once', accepted14.length === 1, accepted14.length);
  check('acceptance copy: job title, then "Lee chose you … Next: message Lee …"', accepted14[0]?.title === 'Rake leaves in my front yard' &&
    accepted14[0]?.body === "Lee chose you for 'Rake leaves in my front yard'. Next: message Lee to agree a day and time.", accepted14[0]);
  const others = (await db.query(`SELECT count(*)::int c FROM public.bounty_requests WHERE bounty_id = $1 AND status = 'rejected'`, [a.bounty])).rows[0].c;
  check('the two other offers are closed', others === 2, others);

  // 2. Retries send nothing twice.
  const before = (await notChosen(db, a.bounty));
  check('a retried accept is refused', (await hire(db, a.requests[14])) === 'request_not_pending');
  check('accepting a closed offer is refused', (await hire(db, a.requests[13])) === 'request_not_pending');
  if (phase === 'migration') {
    await db.query(`SELECT public.fn_notify_offer_not_chosen($1, $2, $3, 'Lee', 'Rake leaves in my front yard')`, [a.bounty, H[13], a.requests[13]]);
  }
  const after = (await notChosen(db, a.bounty));
  check('nothing is sent twice', after.inApp.length === before.inApp.length && after.push.length === before.push.length,
    { before: [before.inApp.length, before.push.length], after: [after.inApp.length, after.push.length] });

  // 3. A failed hire tells nobody.
  const f = await job(db, { failEscrow: true });
  check('a hire whose money is not held fails', (await hire(db, f.requests[14])) === 'insufficient_funds_for_escrow');
  n = await notChosen(db, f.bounty);
  const outboxF = (await db.query(`SELECT count(*)::int c FROM public.notifications_outbox WHERE bounty_id = $1`, [f.bounty])).rows[0].c;
  const pendingF = (await db.query(`SELECT count(*)::int c FROM public.bounty_requests WHERE bounty_id = $1 AND status = 'pending'`, [f.bounty])).rows[0].c;
  check('no notification on a failed hire', n.inApp.length === 0 && outboxF === 0, { inApp: n.inApp.length, outboxF });
  check('every offer is still open after a failed hire', pendingF === 3, pendingF);

  // 4. In-app switched off: the push still goes, no in-app row.
  const p = await job(db);
  await db.query(`INSERT INTO public.notification_channel_preferences VALUES ($1, 'marketplace', 'in_app', false)`, [H[13]]);
  await hire(db, p.requests[15]);
  n = await notChosen(db, p.bounty);
  check('in-app off: push only', n.count(n.inApp, 13) === 0 && n.count(n.push, 13) === 1 && n.count(n.inApp, 14) === 1);
  await db.query(`DELETE FROM public.notification_channel_preferences`);

  // 5. No username: "The poster".
  const q = await job(db, { poster: NAMELESS, hunters: [13, 14] });
  await hire(db, q.requests[14]);
  n = await notChosen(db, q.bounty);
  check('no username: "The poster chose someone else"', n.inApp[0]?.body === "The poster chose someone else for 'Rake leaves in my front yard'. Your offer is closed.", n.inApp[0]?.body);
  const acceptQ = (await db.query(`SELECT body FROM public.notifications_outbox WHERE data->>'type' = 'acceptance' AND bounty_id = $1`, [q.bounty])).rows[0];
  check('no username: "The poster chose you … message the poster …"',
    acceptQ?.body === "The poster chose you for 'Rake leaves in my front yard'. Next: message the poster to agree a day and time.", acceptQ?.body);

  // 6. Cancel: still held for the 17:00 digest (no push), in-app row unread and plain.
  const c = await job(db);
  await db.query(`UPDATE public.bounties SET status = 'cancelled' WHERE id = $1`, [c.bounty]);
  n = await notChosen(db, c.bounty);
  const held = (await db.query(`SELECT count(*)::int c FROM public.hunter_closure_items WHERE bounty_id = $1 AND notification_type = 'application_bounty_closed'`, [c.bounty])).rows[0].c;
  const pushC = (await db.query(`SELECT count(*)::int c FROM public.notifications_outbox WHERE bounty_id = $1`, [c.bounty])).rows[0].c;
  const rowsC = (await db.query(`SELECT user_id, title, body, read FROM public.notifications WHERE data->>'bountyId' = $1`, [c.bounty])).rows;
  check('cancel: 3 closures held for the digest, no immediate push, no not-chosen notice',
    held === 3 && pushC === 0 && n.inApp.length === 0, { held, pushC, notChosen: n.inApp.length });
  check('cancel: one in-app row per helper, unread', rowsC.length === 3 && rowsC.every((r) => r.read === false), rowsC.map((r) => r.read));
  check('cancel copy: "Lee cancelled … Nothing was charged to you."', rowsC.length > 0 && rowsC.every((r) => r.title === 'Rake leaves in my front yard' &&
    r.body === "Lee cancelled 'Rake leaves in my front yard'. Your offer is closed. Nothing was charged to you."), rowsC[0]);

  // 7. Archive keeps the old path: held, read, old copy.
  const ar = await job(db, { hunters: [13] });
  await db.query(`UPDATE public.bounties SET status = 'archived' WHERE id = $1`, [ar.bounty]);
  const rowsA = (await db.query(`SELECT title, read FROM public.notifications WHERE data->>'bountyId' = $1`, [ar.bounty])).rows;
  check('archive: unchanged (one read "Application no longer available" row)',
    rowsA.length === 1 && rowsA[0].read === true && rowsA[0].title === 'Application no longer available', rowsA);

  if (phase === 'migration') {
    const types = (await db.query(`SELECT array_agg(m[1] ORDER BY o) v FROM pg_constraint c,
      regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''::text', 'g') WITH ORDINALITY AS x(m, o) WHERE c.conname = 'notifications_type_check'`)).rows[0].v;
    check('the type list is the repo list (20261027120000) plus moderation_alert and offer_not_chosen', JSON.stringify(types) === JSON.stringify([...REPO_TYPES, 'moderation_alert', 'offer_not_chosen']), types);
    const grants = (await db.query(`SELECT has_function_privilege('authenticated', 'public.fn_notify_offer_not_chosen(uuid,uuid,uuid,text,text)', 'EXECUTE') a,
      has_function_privilege('anon', 'public.fn_notify_offer_not_chosen(uuid,uuid,uuid,text,text)', 'EXECUTE') b,
      has_function_privilege('authenticated', 'public.fn_job_poster_first_name(uuid)', 'EXECUTE') c,
      has_function_privilege('anon', 'public.fn_job_poster_first_name(uuid)', 'EXECUTE') d`)).rows[0];
    check('clients cannot call the new functions', !grants.a && !grants.b && !grants.c && !grants.d, grants);
    // Rollback restores today's behaviour.
    await db.exec(ROLLBACK);
    const r = await job(db, { hunters: [13, 14] });
    await hire(db, r.requests[14]);
    const rb = (await db.query(`SELECT rejection_source FROM public.bounty_requests WHERE id = $1`, [r.requests[14]])).rows[0];
    check('the rollback restores the old function', rb.rejection_source === 'system_bounty_closed', rb);
    const rbc = await job(db, { hunters: [13] });
    await db.query(`UPDATE public.bounties SET status = 'cancelled' WHERE id = $1`, [rbc.bounty]);
    const rbRow = (await db.query(`SELECT title, read FROM public.notifications WHERE data->>'bountyId' = $1`, [rbc.bounty])).rows[0];
    check('the rollback restores the old cancel row (read, old copy)', rbRow?.read === true && rbRow?.title === 'Application no longer available', rbRow);
  }
  await db.close();
  return results;
}

let failed = false;
const old = await run('old');
const oldFails = old.filter((r) => !r.ok);
console.log(`\nBefore the migration (staging today): ${oldFails.length} of ${old.length} checks fail`);
for (const r of old) console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `  ${JSON.stringify(r.detail ?? '')}`}`);
if (oldFails.length === 0) {
  failed = true;
  console.log('  !! the old function passes every check: these checks do not catch the defect');
}

const neu = await run('migration');
const newFails = neu.filter((r) => !r.ok);
console.log(`\nAfter the migration: ${neu.length - newFails.length} of ${neu.length} checks pass`);
for (const r of neu) console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `  ${JSON.stringify(r.detail ?? '')}`}`);
if (newFails.length > 0) failed = true;

process.exit(failed ? 1 : 0);
