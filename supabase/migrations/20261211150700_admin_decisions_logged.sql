-- Threshold changes, trust-review updates and cancellation approvals are
-- logged in admin_action_log (OBS-08, SEC-07).
--
-- Each function is its live staging body on 2026-12-11 with only a log write
-- added (and, for the first two, a read of the row before the change):
--   admin_update_moderation_threshold  md5(prosrc) ef6e9af426477124aa1d525fdb2d2409
--                                      (prod identical)  -> 'threshold_changed'
--   admin_update_trust_review_item     589006a756449f068097bbc45de030f4
--                                      (prod identical)  -> 'trust_review_updated'
--   admin_approve_bounty_cancellation  2b726bd0d4463ac04e6d11001263a1af
--                                      = 20261211120000 (PR #1120). Prod is
--                                      still 6f91e0645feae0a0db45aaffdf1144a0
--                                      (pre-#1120)        -> 'cancellation_approved'
-- md5 is of replace(prosrc, chr(13), '').
--
-- Cancellation approval: the INSERT sits after every money step and before
-- RETURN QUERY. It reads v_refund_tx_id / v_refund_amount / v_applied and
-- changes no money path: refund rule, wallet credit, bounty_cancellations
-- update, status change and bounty_events row are byte-identical. It stays
-- idempotent: approving an already-cancelled job still refunds nothing new
-- (the existing-settlement check is unchanged); it writes one more log row,
-- because a second approval is a second decision.
--
-- Signatures, SECURITY DEFINER, search_path and admin_assert_role() first are
-- unchanged, so grants carry over (CREATE OR REPLACE keeps them).
--
-- ORDER: after 20261211150000 (action types). On prod, also after
-- 20261211120000 (#1120); compare the md5s above against prod first.
--
-- DOWN: supabase/rollbacks/{staging,production}/20261211150700_admin_decisions_logged.down.sql
--   (the three bodies above, unchanged).

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_update_moderation_threshold(p_key text, p_threshold_value numeric DEFAULT NULL::numeric, p_window_minutes integer DEFAULT NULL::integer, p_enabled boolean DEFAULT NULL::boolean)
 RETURNS moderation_alert_thresholds
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_row public.moderation_alert_thresholds;
  v_old public.moderation_alert_thresholds;
BEGIN
  PERFORM public.admin_assert_role();

  -- OBS-08: keep the values before the change for the log.
  SELECT * INTO v_old FROM public.moderation_alert_thresholds WHERE key = p_key FOR UPDATE;

  UPDATE public.moderation_alert_thresholds SET
    threshold_value = COALESCE(p_threshold_value, threshold_value),
    window_minutes  = COALESCE(p_window_minutes, window_minutes),
    enabled         = COALESCE(p_enabled, enabled),
    updated_by      = auth.uid(),
    updated_at      = now()
  WHERE key = p_key
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown moderation threshold: %', p_key USING ERRCODE = 'P0002';
  END IF;
  -- OBS-08 / SEC-07: a threshold change can silence alerts; record it.
  -- Saving the same values again writes nothing.
  IF (v_old.threshold_value, v_old.window_minutes, v_old.enabled)
     IS DISTINCT FROM (v_row.threshold_value, v_row.window_minutes, v_row.enabled) THEN
    INSERT INTO public.admin_action_log
      (admin_user_id, action_type, target_user_id, reason, result, metadata)
    VALUES (
      auth.uid(), 'threshold_changed',
      -- NOT NULL and there is no person concerned: the admin.
      auth.uid(),
      format('Moderation threshold %s changed', p_key), 'success',
      jsonb_build_object(
        'key', p_key,
        'before', jsonb_build_object('threshold_value', v_old.threshold_value,
                                     'window_minutes', v_old.window_minutes, 'enabled', v_old.enabled),
        'after',  jsonb_build_object('threshold_value', v_row.threshold_value,
                                     'window_minutes', v_row.window_minutes, 'enabled', v_row.enabled)));
  END IF;

  RETURN v_row;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_update_trust_review_item(p_id uuid, p_status text, p_resolution text DEFAULT NULL::text, p_notes text DEFAULT NULL::text)
 RETURNS trust_review_queue
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_row public.trust_review_queue%ROWTYPE;
  v_old public.trust_review_queue%ROWTYPE;
BEGIN
  PERFORM public.admin_assert_role();
  IF p_status NOT IN ('open', 'contacted', 'resolved') THEN
    RAISE EXCEPTION 'invalid_status: %', p_status USING ERRCODE = '22023';
  END IF;
  IF p_status = 'resolved' AND p_resolution IS NULL THEN
    RAISE EXCEPTION 'resolution_required' USING ERRCODE = '22023';
  END IF;

  -- OBS-08: keep the state before the change for the log.
  SELECT * INTO v_old FROM public.trust_review_queue WHERE id = p_id FOR UPDATE;

  UPDATE public.trust_review_queue q
     SET status            = p_status,
         resolution        = CASE WHEN p_status = 'resolved' THEN p_resolution END,
         resolution_source = CASE WHEN p_status = 'resolved' THEN 'admin' END,
         resolved_at       = CASE WHEN p_status = 'resolved' THEN now() END,
         resolved_by       = CASE WHEN p_status = 'resolved' THEN auth.uid() END,
         notes             = COALESCE(p_notes, q.notes),
         updated_at        = now()
   WHERE q.id = p_id
  RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'queue_item_not_found' USING ERRCODE = 'P0002';
  END IF;
  -- OBS-08 / SEC-07: record who changed the review item, from what to what.
  -- Re-saving the same status, resolution and notes writes nothing.
  IF (v_old.status, v_old.resolution, v_old.notes)
     IS DISTINCT FROM (v_row.status, v_row.resolution, v_row.notes) THEN
    INSERT INTO public.admin_action_log
      (admin_user_id, action_type, target_user_id, target_bounty_id, reason, result, metadata)
    VALUES (
      auth.uid(), 'trust_review_updated',
      COALESCE(v_row.poster_id, v_row.hunter_id, auth.uid()), v_row.bounty_id,
      COALESCE(NULLIF(btrim(p_resolution), ''), NULLIF(btrim(p_notes), ''),
               format('Review item %s', p_status)),
      'success',
      jsonb_build_object('queue_item_id', p_id, 'kind', v_row.kind,
                         'from_status', v_old.status, 'to_status', v_row.status,
                         'resolution', v_row.resolution, 'notes_changed',
                         v_old.notes IS DISTINCT FROM v_row.notes));
  END IF;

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

  -- OBS-08 / SEC-07: who approved, and what it did with money. Written after
  -- every money step above and changes none of them; it reads only values
  -- they already set. In the same transaction, so an approval is never
  -- left unrecorded.
  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_bounty_id,
     target_transaction_id, amount, reason, result, metadata)
  VALUES (
    auth.uid(), 'cancellation_approved',
    COALESCE(v_bounty.poster_id, v_bounty.user_id, auth.uid()), p_bounty_id,
    v_refund_tx_id, v_refund_amount,
    COALESCE(NULLIF(btrim(p_reason), ''), 'Cancellation approved'), 'success',
    jsonb_build_object('from', v_from, 'refund_applied', v_applied, 'refund_tx', v_refund_tx_id,
                       'payment_architecture_version', v_bounty.payment_architecture_version));

  RETURN QUERY SELECT 'cancelled'::TEXT, v_applied, v_refund_tx_id, v_refund_amount;
END;
$function$;

COMMIT;
