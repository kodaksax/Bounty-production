-- Rollback of 20261207220100_admin_adjustment_actor_and_bounty.sql.
--
-- WARNING: re-opens FIN-02 (any service-role caller can attribute an
-- adjustment to a non-admin). Roll back 20261207220200 first, and deploy the
-- previous admin-withdrawals (it passes p_bounty_id, which the 7-argument
-- function does not accept: PostgREST would answer 404).
--
-- Restores the 7-argument function, the view and admin_bounty_detail exactly
-- as they were. admin_action_log.target_bounty_id is kept: the log is
-- append-only and the column may already hold data. wallet_transactions rows
-- written with a bounty_id keep it.

BEGIN;

DROP FUNCTION IF EXISTS public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid, boolean, uuid);

CREATE FUNCTION public.admin_apply_balance_adjustment(
  p_admin_id               uuid,
  p_user_id                uuid,
  p_amount                 numeric,
  p_reason                 text,
  p_idempotency_key        text,
  p_related_transaction_id uuid    DEFAULT NULL,
  p_withdrawable           boolean DEFAULT false
)
RETURNS TABLE(transaction_id uuid, new_balance numeric, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_reason   text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_key      text := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_wd       boolean := COALESCE(p_withdrawable, false);
  v_existing public.wallet_transactions%rowtype;
  v_tx_id    uuid;
  v_balance  numeric;
  v_delta    numeric;
BEGIN
  IF p_admin_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'admin and target user are required' USING ERRCODE = '22023';
  END IF;
  IF p_admin_id = p_user_id THEN
    RAISE EXCEPTION 'admins cannot adjust their own balance' USING ERRCODE = '42501';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'reason is required' USING ERRCODE = '22023';
  END IF;
  IF v_key IS NULL OR length(v_key) < 8 OR length(v_key) > 200 THEN
    RAISE EXCEPTION 'idempotency key must be 8-200 characters' USING ERRCODE = '22023';
  END IF;
  IF p_amount IS NULL OR p_amount = 0 OR abs(p_amount) > 10000 OR p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'amount must be non-zero, whole cents, and at most $10,000' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('admin_adjustment:' || p_user_id::text || ':' || v_key, 0));

  SELECT * INTO v_existing
    FROM public.wallet_transactions w
   WHERE w.user_id = p_user_id
     AND w.idempotency_key = v_key
     AND w.type = 'admin_adjustment'::public.wallet_tx_type_enum;

  IF FOUND THEN
    IF v_existing.amount <> p_amount
       OR COALESCE((v_existing.metadata ->> 'withdrawable')::boolean, false) <> v_wd THEN
      RAISE EXCEPTION 'idempotency key already used for a different adjustment' USING ERRCODE = '23505';
    END IF;
    SELECT p.balance INTO v_balance FROM public.profiles p WHERE p.id = p_user_id;
    RETURN QUERY SELECT v_existing.id, v_balance, true;
    RETURN;
  END IF;

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, status, description, idempotency_key, metadata)
  VALUES (
    p_user_id,
    'admin_adjustment',
    p_amount,
    'completed',
    'Manual admin adjustment: ' || left(v_reason, 200),
    v_key,
    jsonb_build_object(
      'admin_user_id',          p_admin_id,
      'reason',                 v_reason,
      'related_transaction_id', p_related_transaction_id,
      'withdrawable',           v_wd
    )
  )
  RETURNING id INTO v_tx_id;

  -- wallet_move raises (and rolls everything back) for an unknown user, a
  -- balance that would go negative, or a withdrawable debit above what is
  -- withdrawable.
  IF p_amount > 0 THEN
    v_delta := CASE WHEN v_wd THEN p_amount ELSE 0 END;
    SELECT m.new_balance INTO v_balance FROM public.wallet_move(p_user_id, p_amount, v_delta) m;
    UPDATE public.wallet_transactions SET withdrawable_delta = v_delta WHERE id = v_tx_id;
  ELSIF v_wd THEN
    SELECT m.new_balance INTO v_balance FROM public.wallet_move(p_user_id, p_amount, p_amount) m;
    UPDATE public.wallet_transactions SET withdrawable_delta = p_amount WHERE id = v_tx_id;
  ELSE
    v_balance := public.wallet_debit_spend(v_tx_id, p_user_id, -p_amount);
  END IF;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_transaction_id, amount, reason, result, metadata)
  VALUES (
    p_admin_id, 'manual_balance_adjustment', p_user_id, p_related_transaction_id, p_amount, v_reason, 'success',
    jsonb_build_object('ledger_transaction_id', v_tx_id, 'new_balance', v_balance, 'idempotency_key', v_key,
                       'withdrawable', v_wd)
  );

  RETURN QUERY SELECT v_tx_id, v_balance, false;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid, boolean) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid, boolean) TO service_role;

DROP VIEW public.admin_bounty_financial_state;
CREATE VIEW public.admin_bounty_financial_state AS
 SELECT b.id AS bounty_id,
    b.status::text AS marketplace_status,
    COALESCE(b.poster_id, b.user_id) AS poster_id,
    b.accepted_by AS hunter_id,
    b.amount,
    COALESCE(b.is_for_honor, false) AS is_for_honor,
    b.created_at,
    b.completed_at,
    COALESCE(w.escrow_amount, 0::numeric) AS escrow_amount,
    COALESCE(w.release_amount, 0::numeric) AS release_amount,
    COALESCE(w.refund_amount, 0::numeric) AS refund_amount,
    COALESCE(w.pending_count, 0::bigint) AS pending_ledger_count,
    COALESCE(p.payment_records, 0::bigint) AS payment_records,
    COALESCE(p.stripe_confirmed, false) AS payment_record_confirmed,
    COALESCE(e.webhook_events, 0::bigint) AS webhook_events,
    COALESCE(e.webhook_events, 0::bigint) > 0 OR COALESCE(p.stripe_confirmed, false) AS stripe_confirmed,
        CASE
            WHEN h.reason IS NOT NULL AND b.status::text = 'completed'::text THEN 'release_pending'::text
            WHEN h.reason IS NOT NULL THEN 'escrow_held'::text
            WHEN COALESCE(b.is_for_honor, false) OR COALESCE(b.amount, 0::numeric) = 0::numeric THEN 'not_applicable'::text
            WHEN COALESCE(w.refund_amount, 0::numeric) > 0::numeric AND COALESCE(w.release_amount, 0::numeric) = 0::numeric THEN 'refunded'::text
            WHEN COALESCE(w.release_amount, 0::numeric) > 0::numeric AND (COALESCE(e.webhook_events, 0::bigint) > 0 OR COALESCE(p.stripe_confirmed, false)) THEN 'released_verified'::text
            WHEN COALESCE(w.release_amount, 0::numeric) > 0::numeric THEN 'released_unverified'::text
            WHEN COALESCE(w.escrow_amount, 0::numeric) > 0::numeric AND b.status::text = 'completed'::text THEN 'release_pending'::text
            WHEN COALESCE(w.escrow_amount, 0::numeric) > 0::numeric THEN 'escrow_held'::text
            WHEN b.status::text = 'completed'::text THEN 'completed_unfunded'::text
            ELSE 'unfunded'::text
        END AS financial_status,
    h.reason AS escrow_hold_reason
   FROM bounties b
     LEFT JOIN LATERAL ( SELECT sum(abs(wt.amount)) FILTER (WHERE wt.type::text = 'escrow'::text AND wt.status::text = 'completed'::text) AS escrow_amount,
            sum(abs(wt.amount)) FILTER (WHERE wt.type::text = 'release'::text AND wt.status::text = 'completed'::text) AS release_amount,
            sum(abs(wt.amount)) FILTER (WHERE wt.type::text = 'refund'::text AND wt.status::text = 'completed'::text) AS refund_amount,
            count(*) FILTER (WHERE wt.status::text = 'pending'::text) AS pending_count
           FROM wallet_transactions wt
          WHERE wt.bounty_id = b.id) w ON true
     LEFT JOIN LATERAL ( SELECT count(*) AS payment_records,
            bool_or(bp.stripe_charge_id IS NOT NULL OR bp.stripe_transfer_id IS NOT NULL) AS stripe_confirmed
           FROM bounty_payments bp
          WHERE bp.bounty_id = b.id) p ON true
     LEFT JOIN LATERAL ( SELECT count(*) AS webhook_events
           FROM bounty_events be
          WHERE be.bounty_id = b.id AND be.source = 'webhook'::text AND (be.event_type = ANY (ARRAY['stripe.payment_intent.succeeded'::text, 'stripe.charge.succeeded'::text, 'stripe.charge.captured'::text, 'stripe.transfer.created'::text, 'stripe.transfer.paid'::text, 'stripe.payout.paid'::text, 'stripe.checkout.session.completed'::text, 'stripe.checkout.session.async_payment_succeeded'::text]))) e ON true
     CROSS JOIN LATERAL ( SELECT fn_bounty_unsettled_escrow_reason(b.id) AS reason) h;
REVOKE ALL ON public.admin_bounty_financial_state FROM anon, authenticated;
GRANT ALL ON public.admin_bounty_financial_state TO service_role;

CREATE OR REPLACE FUNCTION public.admin_bounty_detail(p_bounty_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v jsonb;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT jsonb_build_object(
    'bounty', jsonb_build_object(
      'id', b.id,
      'title', b.title,
      'description', b.description,
      'amount', b.amount,
      'is_for_honor', COALESCE(b.is_for_honor, false),
      'category', b.category,
      'location', b.location,
      'neighborhood', b.neighborhood,
      'zip_code', b.zip_code,
      'work_type', b.work_type,
      'created_at', b.created_at,
      'updated_at', b.updated_at,
      'deadline', b.deadline,
      'completed_at', b.completed_at,
      'is_stale', COALESCE(b.is_stale, false),
      'stale_reason', b.stale_reason,
      'payment_architecture_version', b.payment_architecture_version,
      'funding_mode', b.funding_mode
    ),
    'poster', (SELECT jsonb_build_object('id', p.id, 'username', COALESCE(p.username, p.display_name),
                                         'account_status', COALESCE(p.account_status, 'active'),
                                         'verification_status', p.verification_status,
                                         'risk_level', p.risk_level)
               FROM public.profiles p WHERE p.id = COALESCE(b.poster_id, b.user_id)),
    'hunter', (SELECT jsonb_build_object('id', p.id, 'username', COALESCE(p.username, p.display_name),
                                         'account_status', COALESCE(p.account_status, 'active'),
                                         'verification_status', p.verification_status,
                                         'risk_level', p.risk_level)
               FROM public.profiles p WHERE p.id = b.accepted_by),

    'marketplace', jsonb_build_object(
      'status', b.status,
      'applications', (SELECT count(*) FROM public.bounty_requests r WHERE r.bounty_id = b.id),
      'applications_pending', (SELECT count(*) FROM public.bounty_requests r
                                WHERE r.bounty_id = b.id AND r.status::text = 'pending'),
      'completion_submissions', (SELECT count(*) FROM public.completion_submissions c WHERE c.bounty_id = b.id)
    ),

    'financial', (SELECT to_jsonb(f) FROM public.admin_bounty_financial_state f WHERE f.bounty_id = b.id),

    'moderation', jsonb_build_object(
      'reports', (SELECT count(*) FROM public.reports r
                   WHERE r.content_type = 'bounty' AND r.content_id = b.id),
      'reports_open', (SELECT count(*) FROM public.reports r
                        WHERE r.content_type = 'bounty' AND r.content_id = b.id
                          AND COALESCE(r.status, 'pending') = 'pending'),
      'disputes', (SELECT count(*) FROM public.bounty_disputes d WHERE d.bounty_id = b.id),
      'warnings', (SELECT count(*) FROM public.admin_warnings a WHERE a.bounty_id = b.id),
      'suspicious_reasons', COALESCE(
        (SELECT jsonb_agg(DISTINCT s.reason) FROM public.admin_suspicious_listings() s
          WHERE s.bounty_id = b.id), '[]'::jsonb)
    )
  ) INTO v
  FROM public.bounties b
  WHERE b.id = p_bounty_id;

  RETURN v;
END;
$function$;

COMMIT;
