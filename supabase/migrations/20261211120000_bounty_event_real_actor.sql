-- OPS-07: a bounty's status events record who really changed it.
--
-- trg_bounty_events_from_bounties credited every status change to the poster
-- (actor_id = COALESCE(poster_id, user_id)), including admin changes and the
-- absent-poster sweep's archives. admin_set_bounty_status already writes its
-- own admin.status_changed event with the right actor, so each admin change
-- showed up twice: once correctly, once as the poster.
--
-- Now:
--   * fn_event_actor_begin(kind, via) sets a transaction-local app.actor
--     (set_config(..., true)) and returns the previous value, which the caller
--     puts back right after its UPDATE.
--   * fn_bounty_event_actor(poster, helper) is what the triggers read:
--       app.actor kind 'admin'   -> the signed-in admin, only if is_admin()
--       app.actor kind 'system'  -> no person, only with no signed-in user
--                                   (cron) or an admin running it by hand
--       a signed-in user         -> that user: poster / helper / admin / user
--       nobody                   -> the poster, as before, marked
--                                   'unattributed' (service-role edge
--                                   functions acting for a person)
--     A claim that does not match the session is ignored, so nothing a client
--     can send makes an event say "admin" or "system".
--   * admin_set_bounty_status, admin_approve_bounty_cancellation and
--     fn_sweep_absent_posters set app.actor around their UPDATE. Their bodies
--     are otherwise byte-for-byte what staging and prod run (md5 checked
--     2026-12-11). admin_moderation_transition differs between staging and
--     prod, so it is NOT redefined here: it runs as the admin, and the
--     signed-in-user rule above already credits the admin.
--   * Status events carry metadata.actor_kind / actor_via; admin and system
--     changes are written with source 'system' (CHECK allows it).
--   * The delete trigger also records hard deletes of jobs that were already
--     closed ('bounty.hard_deleted'; it used to skip them), with the title,
--     status, amount and created_at, so the admin can still open a deleted job.
--
-- New events only. Existing rows are not rewritten.
--
-- Keeps: admin_assert_role() first, the 55000 escrow refusal, the idempotent
-- no-op, pinned search_path, grants (CREATE OR REPLACE keeps the ACL).
--
-- DOWN: supabase/rollbacks/{staging,production}/20261211120000_bounty_event_real_actor.down.sql
--   restores the five original bodies and drops the two helpers.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_event_actor_begin(p_kind text, p_via text)
RETURNS text
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prior text := COALESCE(current_setting('app.actor', true), '');
BEGIN
  IF p_kind NOT IN ('admin', 'system') THEN
    RAISE EXCEPTION 'fn_event_actor_begin: unknown actor kind %', p_kind USING ERRCODE = '22023';
  END IF;
  PERFORM set_config(
    'app.actor',
    jsonb_build_object('kind', p_kind, 'via', p_via)::text,
    true);
  RETURN v_prior;
END;
$$;

COMMENT ON FUNCTION public.fn_event_actor_begin(text, text) IS
  'OPS-07: marks the rest of this transaction''s bounty status changes as made by an admin or a system job. Returns the previous app.actor; put it back with set_config(''app.actor'', <prior>, true) after the UPDATE.';

REVOKE ALL ON FUNCTION public.fn_event_actor_begin(text, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_bounty_event_actor(p_poster uuid, p_helper uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_raw text := NULLIF(current_setting('app.actor', true), '');
  v_set jsonb;
  v_uid uuid := auth.uid();
BEGIN
  IF v_raw IS NOT NULL THEN
    BEGIN
      v_set := v_raw::jsonb;
    EXCEPTION WHEN OTHERS THEN
      v_set := NULL;
    END;
  END IF;

  IF v_set ->> 'kind' = 'admin' AND v_uid IS NOT NULL AND public.is_admin() THEN
    RETURN jsonb_build_object('kind', 'admin', 'id', v_uid, 'via', v_set ->> 'via');
  END IF;
  IF v_set ->> 'kind' = 'system' AND (v_uid IS NULL OR public.is_admin()) THEN
    RETURN jsonb_build_object('kind', 'system', 'id', NULL, 'via', v_set ->> 'via');
  END IF;

  IF v_uid IS NOT NULL THEN
    RETURN jsonb_build_object(
      'kind', CASE
                WHEN v_uid = p_poster THEN 'poster'
                WHEN v_uid = p_helper THEN 'helper'
                WHEN public.is_admin() THEN 'admin'
                ELSE 'user'
              END,
      'id', v_uid);
  END IF;

  RETURN jsonb_build_object('kind', 'unattributed', 'id', p_poster);
END;
$$;

COMMENT ON FUNCTION public.fn_bounty_event_actor(uuid, uuid) IS
  'OPS-07: who made the current bounty change, for the bounty_events triggers. {kind: admin|system|poster|helper|user|unattributed, id, via}.';

REVOKE ALL ON FUNCTION public.fn_bounty_event_actor(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_bounty_events_from_bounties()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_stamp text;
  v_poster_cancel boolean;
  v_actor jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.record_bounty_event(
      'bounty.posted:' || NEW.id,
      'bounty.posted',
      'app',
      NEW.id,
      COALESCE(NEW.poster_id, NEW.user_id),
      NEW.created_at,
      CASE WHEN COALESCE(NEW.is_for_honor, false) THEN NULL ELSE NEW.amount END,
      NULL,
      jsonb_build_object(
        'title', NEW.title,
        'category', NEW.category,
        'is_for_honor', COALESCE(NEW.is_for_honor, false),
        'funding_mode', NEW.funding_mode,
        'payment_architecture_version', NEW.payment_architecture_version
      )
    );
    RETURN NULL;
  END IF;

  -- A transition is keyed on the row's own updated_at, so the same UPDATE
  -- replayed produces the same key while a genuine later transition to the
  -- same status (open -> in_progress -> open -> in_progress) does not collide.
  v_stamp := to_char(COALESCE(NEW.updated_at, now()) AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US');

  IF NEW.accepted_by IS DISTINCT FROM OLD.accepted_by AND NEW.accepted_by IS NOT NULL THEN
    PERFORM public.record_bounty_event(
      'bounty.accepted:' || NEW.id || ':' || NEW.accepted_by,
      'bounty.accepted',
      'app',
      NEW.id,
      NEW.accepted_by,
      COALESCE(NEW.updated_at, now()),
      CASE WHEN COALESCE(NEW.is_for_honor, false) THEN NULL ELSE NEW.amount END,
      NULL,
      jsonb_build_object('poster_id', COALESCE(NEW.poster_id, NEW.user_id), 'hunter_id', NEW.accepted_by)
    );
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    -- SBA-10: soft-deleting an open bounty nobody was hired for is the poster
    -- cancelling it (bountyService.delete's FK fallback), not a tidy-up.
    v_poster_cancel := NEW.status::text = 'deleted'
                       AND OLD.status::text = 'open'
                       AND OLD.accepted_by IS NULL;
    -- OPS-07: who really changed it. Admin and system changes used to be
    -- credited to the poster. Only an unattributed change still is.
    v_actor := public.fn_bounty_event_actor(COALESCE(NEW.poster_id, NEW.user_id),
                                           COALESCE(NEW.accepted_by, OLD.accepted_by));
    PERFORM public.record_bounty_event(
      'bounty.status:' || NEW.id || ':' || NEW.status || ':' || v_stamp,
      CASE
        WHEN NEW.status::text = 'completed' THEN 'bounty.completed'
        WHEN NEW.status::text = 'cancelled' THEN 'bounty.cancelled'
        WHEN NEW.status::text = 'in_progress' THEN 'bounty.in_progress'
        WHEN v_poster_cancel THEN 'bounty.cancelled'
        ELSE 'bounty.status_changed'
      END,
      CASE WHEN v_actor ->> 'kind' IN ('admin', 'system') THEN 'system' ELSE 'app' END,
      NEW.id,
      (v_actor ->> 'id')::uuid,
      COALESCE(
        CASE WHEN NEW.status::text = 'completed' THEN NEW.completed_at AT TIME ZONE 'UTC' END,
        NEW.updated_at,
        now()
      ),
      CASE WHEN COALESCE(NEW.is_for_honor, false) THEN NULL ELSE NEW.amount END,
      NULL,
      jsonb_build_object('from', OLD.status, 'to', NEW.status, 'hunter_id', NEW.accepted_by,
                         'actor_kind', v_actor ->> 'kind', 'actor_via', v_actor ->> 'via')
        || CASE WHEN v_poster_cancel THEN
             jsonb_build_object(
               'via', 'soft_delete',
               'by_poster', auth.uid() IS NOT NULL AND auth.uid() = COALESCE(NEW.poster_id, NEW.user_id)
             )
           ELSE '{}'::jsonb END
    );
  END IF;

  IF COALESCE(NEW.is_stale, false) AND NOT COALESCE(OLD.is_stale, false) THEN
    PERFORM public.record_bounty_event(
      'bounty.stale:' || NEW.id || ':' || v_stamp,
      'bounty.flagged_stale',
      'system',
      NEW.id,
      NULL,
      COALESCE(NEW.stale_detected_at, NEW.updated_at, now()),
      NULL,
      NULL,
      jsonb_build_object('reason', NEW.stale_reason)
    );
  END IF;

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Observability must never break the marketplace.
  RAISE WARNING 'bounty_events: bounties trigger suppressed error: %', SQLERRM;
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_bounty_events_from_bounty_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor  uuid;
  v_poster uuid;
  v_who    jsonb;
BEGIN
  -- Assigned here, not in DECLARE: an error in a DECLARE initialiser is
  -- raised outside this block's EXCEPTION handler and would abort the delete.
  v_actor  := auth.uid();
  v_poster := COALESCE(OLD.poster_id, OLD.user_id);
  v_who    := public.fn_bounty_event_actor(v_poster, OLD.accepted_by);

  PERFORM public.record_bounty_event(
    'bounty.deleted:' || OLD.id,
    -- A job already closed is only being removed, not cancelled.
    CASE WHEN OLD.status::text IN ('cancelled', 'deleted', 'archived', 'completed')
         THEN 'bounty.hard_deleted' ELSE 'bounty.cancelled' END,
    CASE WHEN v_actor IS NULL OR v_who ->> 'kind' IN ('admin', 'system') THEN 'system' ELSE 'app' END,
    OLD.id,
    (v_who ->> 'id')::uuid,
    now(),
    CASE WHEN COALESCE(OLD.is_for_honor, false) THEN NULL ELSE OLD.amount END,
    NULL,
    jsonb_build_object(
      'from', OLD.status,
      'to', 'deleted',
      'via', 'delete',
      'by_poster', v_actor IS NOT NULL AND v_actor = v_poster,
      'poster_id', v_poster,
      'hunter_id', OLD.accepted_by,
      'funding_mode', OLD.funding_mode,
      'is_for_honor', COALESCE(OLD.is_for_honor, false),
      -- The row is gone after this, so carry what the "genuine" filter needs.
      'is_test', COALESCE(OLD.is_test, false),
      'actor_kind', v_who ->> 'kind',
      'actor_via', v_who ->> 'via',
      -- Enough to rebuild a read-only view of the job once the row is gone.
      'title', OLD.title,
      'status', OLD.status,
      'amount', OLD.amount,
      'created_at', OLD.created_at
    )
  );
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Observability must never break the marketplace.
  RAISE WARNING 'bounty_events: bounty delete trigger suppressed error: %', SQLERRM;
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_set_bounty_status(p_bounty_id uuid, p_status text, p_reason text DEFAULT NULL::text)
 RETURNS bounties
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_row  public.bounties%rowtype;
  v_from text;
  v_held text;
  v_prior_actor text;
BEGIN
  PERFORM public.admin_assert_role();

  IF p_status NOT IN ('open','in_progress','completed','archived','cancelled','cancellation_requested','deleted') THEN
    RAISE EXCEPTION 'invalid bounty status: %', p_status USING ERRCODE = '22023';
  END IF;

  -- Lock the row so the escrow check and the update see the same state.
  SELECT * INTO v_row FROM public.bounties WHERE id = p_bounty_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bounty % not found', p_bounty_id USING ERRCODE = 'P0002';
  END IF;

  v_from := v_row.status::text;

  -- Idempotent no-op: already in the requested status (double submission,
  -- stale admin list, or a race with another admin session).
  IF v_from = p_status THEN
    RETURN v_row;
  END IF;

  IF NULLIF(btrim(COALESCE(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'a reason is required for an admin status change' USING ERRCODE = '22023';
  END IF;

  IF NOT public.admin_bounty_status_transition_allowed(v_from, p_status) THEN
    RAISE EXCEPTION 'illegal bounty status transition: % -> %', v_from, p_status USING ERRCODE = '22023';
  END IF;

  -- Anything that ends the engagement, or puts it back on the market, must
  -- not leave money behind. Resuming (cancellation_requested -> in_progress)
  -- and starting work (open -> in_progress) keep the escrow where it is.
  IF p_status IN ('completed', 'cancelled', 'archived', 'deleted', 'open') THEN
    v_held := public.fn_bounty_unsettled_escrow_reason(p_bounty_id);
    IF v_held IS NOT NULL THEN
      RAISE EXCEPTION 'escrow_unsettled:%', v_held
        USING ERRCODE = '55000',
              HINT = 'Settle the money first: approve the cancellation (refunds the poster) or resolve the dispute (release or refund).';
    END IF;
  END IF;

  -- OPS-07: the status trigger credits this change to the admin, not the poster.
  v_prior_actor := public.fn_event_actor_begin('admin', 'admin_set_bounty_status');
  EXECUTE format('UPDATE public.bounties SET status = %L, updated_at = now() WHERE id = $1', p_status)
    USING p_bounty_id;
  PERFORM set_config('app.actor', v_prior_actor, true);

  IF to_regprocedure(
       'public.record_bounty_event(text,text,text,uuid,uuid,timestamptz,numeric,text,jsonb)'
     ) IS NOT NULL THEN
    PERFORM public.record_bounty_event(
      'admin.status_changed:' || p_bounty_id::text || ':'
        || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US'),
      'admin.status_changed', 'system', p_bounty_id, auth.uid(), now(), NULL, NULL,
      jsonb_build_object('from', v_from, 'to', p_status, 'reason', btrim(p_reason)));
  END IF;

  SELECT * INTO v_row FROM public.bounties WHERE id = p_bounty_id;
  RETURN v_row;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_approve_bounty_cancellation(p_bounty_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS TABLE(bounty_status text, refund_applied boolean, refund_transaction_id uuid, refund_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_bounty              public.bounties%rowtype;
  v_from                TEXT;
  v_recipient_id        UUID;
  v_escrow_tx_id        UUID;
  v_escrow_tx_amount    NUMERIC;
  v_existing_settlement UUID;
  v_refund_tx_id        UUID;
  v_refund_amount       NUMERIC;
  v_applied             BOOLEAN := FALSE;
  v_prior_actor         TEXT;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT * INTO v_bounty FROM public.bounties WHERE id = p_bounty_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bounty % not found', p_bounty_id USING ERRCODE = 'P0002';
  END IF;

  v_from := v_bounty.status::text;

  IF v_from NOT IN ('cancellation_requested', 'cancelled') THEN
    RAISE EXCEPTION 'cannot approve cancellation from status %', v_from
      USING ERRCODE = '22023';
  END IF;

  IF NOT COALESCE(v_bounty.is_for_honor, FALSE)
     AND COALESCE(v_bounty.amount, 0) > 0
     AND COALESCE(v_bounty.payment_architecture_version, 1) = 1
  THEN
    SELECT wt.id INTO v_existing_settlement
      FROM public.wallet_transactions wt
     WHERE wt.bounty_id = p_bounty_id
       AND wt.type   IN ('refund', 'release')
       AND wt.status IN ('completed', 'pending')
     LIMIT 1;

    IF v_existing_settlement IS NULL THEN
      SELECT wt.id, wt.amount, wt.user_id
        INTO v_escrow_tx_id, v_escrow_tx_amount, v_recipient_id
        FROM public.wallet_transactions wt
       WHERE wt.bounty_id = p_bounty_id
         AND wt.type      = 'escrow'
         AND wt.status    = 'completed'
       LIMIT 1;

      v_recipient_id := COALESCE(
        v_recipient_id, v_bounty.poster_id, v_bounty.user_id
      );
      v_refund_amount := ABS(COALESCE(v_escrow_tx_amount, 0));

      IF v_escrow_tx_id IS NOT NULL
         AND v_refund_amount > 0
         AND v_recipient_id IS NOT NULL
      THEN
        INSERT INTO public.wallet_transactions (
          user_id, bounty_id, type, amount, description, status, metadata
        ) VALUES (
          v_recipient_id,
          p_bounty_id,
          'refund',
          v_refund_amount,
          'Refund for bounty ' || p_bounty_id::text || ': cancellation approved',
          'completed',
          jsonb_build_object(
            'bounty_id',             p_bounty_id,
            'escrow_transaction_id', v_escrow_tx_id,
            'reason',                COALESCE(p_reason, 'cancellation_approved'),
            'refund_percentage',     100,
            'original_escrow_amount', v_refund_amount,
            'approved_by',           auth.uid(),
            'refunded_at',           now()
          )
        )
        RETURNING id INTO v_refund_tx_id;

        PERFORM public.wallet_credit_escrow_refund(v_refund_tx_id, v_recipient_id, v_refund_amount);
        v_applied := TRUE;
      ELSE
        v_refund_amount := NULL;
      END IF;
    ELSE
      v_refund_tx_id  := v_existing_settlement;
      v_refund_amount := NULL;
    END IF;
  END IF;

  UPDATE public.bounty_cancellations AS bc
     SET status           = 'accepted',
         responder_id     = COALESCE(bc.responder_id, auth.uid()),
         response_message = COALESCE(
           bc.response_message,
           COALESCE(p_reason, 'Cancellation approved by support.')
         ),
         refund_amount    = COALESCE(bc.refund_amount, v_refund_amount),
         resolved_at      = COALESCE(bc.resolved_at, now())
   WHERE bc.bounty_id = p_bounty_id
     AND bc.status    = 'pending';

  IF v_from <> 'cancelled' THEN
    -- OPS-07: credit the cancellation to the admin, not the poster.
    v_prior_actor := public.fn_event_actor_begin('admin', 'admin_approve_bounty_cancellation');
    UPDATE public.bounties
       SET status = 'cancelled', updated_at = now()
     WHERE id = p_bounty_id;
    PERFORM set_config('app.actor', v_prior_actor, true);
  END IF;

  IF to_regprocedure(
       'public.record_bounty_event(text,text,text,uuid,uuid,timestamptz,numeric,text,jsonb)'
     ) IS NOT NULL THEN
    PERFORM public.record_bounty_event(
      'admin.cancellation_approved:' || p_bounty_id::text || ':'
        || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US'),
      'admin.cancellation_approved', 'system', p_bounty_id, auth.uid(), now(),
      v_refund_amount, NULL,
      jsonb_build_object(
        'from',           v_from,
        'to',             'cancelled',
        'reason',         p_reason,
        'refund_applied', v_applied,
        'refund_tx',      v_refund_tx_id
      ));
  END IF;

  RETURN QUERY SELECT 'cancelled'::TEXT, v_applied, v_refund_tx_id, v_refund_amount;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_sweep_absent_posters(p_dry_run boolean DEFAULT true, p_absent_days integer DEFAULT NULL::integer)
 RETURNS TABLE(sweep_id uuid, request_id uuid, bounty_id uuid, hunter_id uuid, poster_id uuid, poster_is_internal boolean, poster_last_active_at timestamp with time zone, bounty_action text, request_created_at timestamp with time zone, dry_run boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_days      integer;
  v_sweep_id  uuid := gen_random_uuid();
  r           record;
  v_ids       uuid[];
  v_locked    boolean;
  v_status    text;
  v_worker    uuid;
  v_accepted  uuid;
  v_poster    uuid;
  v_is_test   boolean;
  v_flagged   boolean;
  v_funded    boolean;
  v_action    text;
  v_scanned   integer := 0;
  v_swept     integer := 0;
  v_skipped   integer := 0;
  v_closed    integer := 0;
  v_prior_actor text;
BEGIN
  SELECT absent_poster_days INTO v_days FROM public.posting_policy_config WHERE id = true;
  v_days := COALESCE(p_absent_days, v_days, 14);
  IF v_days < 7 THEN
    RAISE EXCEPTION 'absent_days % is below the 7-day floor', v_days;
  END IF;

  -- Written first so a real run is recorded even if it finds nothing.
  IF NOT p_dry_run THEN
    INSERT INTO public.absent_poster_sweep_runs (sweep_id, absent_days)
    VALUES (v_sweep_id, v_days);
  END IF;

  FOR r IN
    WITH open_unassigned AS (
      SELECT b.id AS bounty_id, b.poster_id, b.title,
             EXISTS (SELECT 1 FROM public.bounty_requests br
                     WHERE br.bounty_id = b.id AND br.status = 'pending' AND br.hunter_id IS NOT NULL) AS has_pending,
             -- Path (b) eligibility: a dead listing with nothing pending is
             -- only swept for external posters on real bounties, and only
             -- once (a funded one stays open, flagged, for a human).
             (b.is_test IS NOT TRUE
              AND NOT COALESCE(pi.is_internal, false)
              AND NOT (COALESCE(b.is_stale, false) AND b.stale_reason = 'poster_absent')) AS empty_eligible
      FROM public.bounties b
      LEFT JOIN public.profiles pi ON pi.id = b.poster_id
      WHERE b.status::text = 'open'
        AND b.poster_id IS NOT NULL
        -- An open bounty with a worker is in an inconsistent state (seen:
        -- 2a39dbf2, accepted 09-07, still open). Not this sweep's to fix.
        AND b.accepted_by IS NULL
        AND b.accepted_request_id IS NULL
    ),
    cand AS (
      SELECT o.bounty_id, o.poster_id, o.title, o.has_pending, o.empty_eligible,
             -- Dry-run reporting only; the real path re-evaluates after the lock.
             (public.fn_bounty_may_hold_funds(o.bounty_id)
              OR EXISTS (SELECT 1 FROM public.bounty_owner_refund_claims oc
                         WHERE oc.bounty_id = o.bounty_id)) AS maybe_funded
      FROM open_unassigned o
      WHERE o.has_pending OR o.empty_eligible
    ),
    posters AS (SELECT DISTINCT c.poster_id FROM cand c),
    msg AS (
      SELECT m.sender_id AS poster_id, max(m.created_at) AS last_at
      FROM public.messages m WHERE m.sender_id IN (SELECT p.poster_id FROM posters p) GROUP BY 1
    ),
    posted AS (
      SELECT pb.poster_id, max(pb.created_at) AS last_at
      FROM public.bounties pb WHERE pb.poster_id IN (SELECT p.poster_id FROM posters p) GROUP BY 1
    ),
    decided AS (
      SELECT q.poster_id, max(GREATEST(
               COALESCE(q.accepted_at AT TIME ZONE 'UTC', '-infinity'),
               CASE WHEN q.rejection_source = 'poster'
                    THEN COALESCE(q.rejected_at AT TIME ZONE 'UTC', '-infinity') ELSE '-infinity' END,
               COALESCE(q.poster_interacted_at, '-infinity'))) AS last_at
      FROM public.bounty_requests q WHERE q.poster_id IN (SELECT p.poster_id FROM posters p) GROUP BY 1
    ),
    activity AS (
      SELECT p.poster_id,
             COALESCE(pr.is_internal, false) AS is_internal,
             NULLIF(GREATEST(
               COALESCE(pr.last_session_at, '-infinity'),
               COALESCE(u.last_sign_in_at, '-infinity'),
               COALESCE(msg.last_at, '-infinity'),
               COALESCE(posted.last_at, '-infinity'),
               COALESCE(decided.last_at, '-infinity')
             ), '-infinity'::timestamptz) AS last_active
      FROM posters p
      LEFT JOIN public.profiles pr ON pr.id = p.poster_id
      LEFT JOIN auth.users u       ON u.id = p.poster_id
      LEFT JOIN msg                ON msg.poster_id = p.poster_id
      LEFT JOIN posted             ON posted.poster_id = p.poster_id
      LEFT JOIN decided            ON decided.poster_id = p.poster_id
    )
    SELECT c.bounty_id, c.poster_id, c.title, c.maybe_funded, c.has_pending, c.empty_eligible,
           a.is_internal, a.last_active
    FROM cand c
    JOIN activity a ON a.poster_id = c.poster_id
    WHERE a.last_active IS NULL OR a.last_active < now() - make_interval(days => v_days)
    ORDER BY c.poster_id, c.bounty_id
  LOOP
    v_scanned := v_scanned + 1;

    IF p_dry_run THEN
      v_action := CASE WHEN r.maybe_funded THEN 'flagged_funded' ELSE 'archived' END;
      RETURN QUERY
      SELECT v_sweep_id, br.id, br.bounty_id, br.hunter_id, br.poster_id, r.is_internal, r.last_active,
             v_action, br.created_at, true
      FROM public.bounty_requests br
      WHERE br.bounty_id = r.bounty_id AND br.status = 'pending' AND br.hunter_id IS NOT NULL;
      -- Nothing pending: one row for the bounty itself.
      IF NOT FOUND THEN
        RETURN QUERY
        SELECT v_sweep_id, NULL::uuid, r.bounty_id, NULL::uuid, r.poster_id, r.is_internal, r.last_active,
               v_action, NULL::timestamptz, true;
      END IF;
      CONTINUE;
    END IF;

    -- The scan above held no locks. Lock the pending requests, then the
    -- bounty -- fn_accept_bounty_request's order -- and re-check the bounty
    -- before writing. NOWAIT on both: a row someone else holds means this
    -- bounty is mid-change, so skip it this run instead of waiting (waiting
    -- while holding locks is how a sweep would deadlock with an accept or a
    -- bounty close, which lock in the opposite order).
    v_locked := true;
    BEGIN
      PERFORM 1 FROM public.bounty_requests br
      WHERE br.bounty_id = r.bounty_id AND br.status = 'pending' AND br.hunter_id IS NOT NULL
      ORDER BY br.id
      FOR UPDATE NOWAIT;

      SELECT b.status::text, b.accepted_by, b.accepted_request_id, b.poster_id,
             COALESCE(b.is_test, false),
             COALESCE(b.is_stale, false) AND b.stale_reason IS NOT DISTINCT FROM 'poster_absent'
        INTO v_status, v_worker, v_accepted, v_poster, v_is_test, v_flagged
      FROM public.bounties b WHERE b.id = r.bounty_id
      FOR UPDATE NOWAIT;
    EXCEPTION WHEN lock_not_available THEN
      v_locked := false;
    END;

    IF NOT v_locked
       OR v_status IS DISTINCT FROM 'open'
       OR v_worker IS NOT NULL
       OR v_accepted IS NOT NULL
       OR v_poster IS DISTINCT FROM r.poster_id THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;

    -- Funding is re-read under the lock, never taken from the scan. A live
    -- owner-refund claim (#883) means escrow is or was being returned: flag,
    -- never archive.
    v_funded := public.fn_bounty_may_hold_funds(r.bounty_id)
                OR EXISTS (SELECT 1 FROM public.bounty_owner_refund_claims oc
                           WHERE oc.bounty_id = r.bounty_id);
    v_action := CASE WHEN v_funded THEN 'flagged_funded' ELSE 'archived' END;

    -- Notifications are inserted straight from the closed rows, so each notice
    -- goes to exactly the hunter whose request it names. Only claim the
    -- bounty closed when it actually will be (unfunded -> archived below);
    -- a funded bounty stays open with is_stale set.
    WITH closed AS (
      UPDATE public.bounty_requests br
      SET status = 'rejected', rejection_source = 'system_poster_absent'
      WHERE br.bounty_id = r.bounty_id AND br.status = 'pending' AND br.hunter_id IS NOT NULL
      RETURNING br.id, br.hunter_id
    ),
    notified AS (
      INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
      SELECT
        jsonb_build_array(c.hunter_id),
        'Application closed',
        CASE WHEN v_funded
          THEN 'The poster of "' || COALESCE(r.title, 'this bounty') || '" hasn''t been active on Bounty, so we closed your application -- this wasn''t a rejection. There are other bounties open nearby.'
          ELSE 'The poster of "' || COALESCE(r.title, 'this bounty') || '" hasn''t been active on Bounty, so we closed the bounty and your application -- this wasn''t a rejection. There are other bounties open nearby.'
        END,
        jsonb_build_object('type', 'application_expired', 'bountyId', r.bounty_id,
                           'applicationId', c.id, 'requestId', c.id, 'reason', 'poster_absent',
                           'bountyClosed', NOT v_funded),
        r.bounty_id::text
      FROM closed c
      RETURNING 1
    )
    SELECT array_agg(c.id ORDER BY c.id) INTO v_ids FROM closed c;

    -- Nothing pending (path (b), or the scan's pending rows were decided in
    -- the meantime): sweep the listing itself only if it is eligible on the
    -- state just read under the lock.
    IF v_ids IS NULL
       AND (v_is_test OR r.is_internal OR v_flagged) THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;
    v_ids := COALESCE(v_ids, '{}'::uuid[]);

    -- Requests are already closed above, so the BNTY-11 close trigger finds
    -- nothing pending and cannot relabel them system_bounty_closed.
    -- OPS-07: the archive is the sweep's, not the poster's.
    v_prior_actor := public.fn_event_actor_begin('system', 'fn_sweep_absent_posters');
    IF v_funded THEN
      UPDATE public.bounties
      SET is_stale = true, stale_reason = 'poster_absent', stale_detected_at = now()
      WHERE id = r.bounty_id;
    ELSE
      UPDATE public.bounties
      SET status = 'archived', is_stale = true, stale_reason = 'poster_absent', stale_detected_at = now()
      WHERE id = r.bounty_id;
    END IF;
    PERFORM set_config('app.actor', v_prior_actor, true);

    INSERT INTO public.absent_poster_sweep_log
      (sweep_id, absent_days, poster_id, poster_is_internal, poster_last_active_at,
       bounty_id, bounty_action, requests_closed, request_ids)
    VALUES
      (v_sweep_id, v_days, r.poster_id, r.is_internal, r.last_active, r.bounty_id,
       v_action, cardinality(v_ids), v_ids);

    v_swept  := v_swept + 1;
    v_closed := v_closed + cardinality(v_ids);

    IF cardinality(v_ids) = 0 THEN
      RETURN QUERY
      SELECT v_sweep_id, NULL::uuid, r.bounty_id, NULL::uuid, r.poster_id, r.is_internal, r.last_active,
             v_action, NULL::timestamptz, false;
    ELSE
      RETURN QUERY
      SELECT v_sweep_id, br.id, br.bounty_id, br.hunter_id, br.poster_id, r.is_internal, r.last_active,
             v_action, br.created_at, false
      FROM public.bounty_requests br
      WHERE br.id = ANY (v_ids);
    END IF;
  END LOOP;

  IF NOT p_dry_run THEN
    UPDATE public.absent_poster_sweep_runs s
    SET finished_at      = now(),
        bounties_scanned = v_scanned,
        bounties_swept   = v_swept,
        bounties_skipped = v_skipped,
        requests_closed  = v_closed
    WHERE s.sweep_id = v_sweep_id;
  END IF;
END;
$function$;

COMMIT;
