-- Hold risky releases for a person to look at.
--
-- THE RULE (every number is a column of release_review_config):
--   gross >= hold_min_amount AND
--     ( released within fast_release_minutes of funding
--       OR both accounts younger than new_account_days and either has Radar
--          history )
--   => no money moves; a release_reviews row is written with status
--      'release_pending' and an ops alert pages the admins.
-- Any release of alert_min_amount or more raises an ops alert, held or not.
--
-- WHERE "release_pending" LIVES. It is the status of the review row, not of the
-- rail's own record: bounty_payments.status = 'release_pending' already means
-- "a Stripe transfer was requested", and reconciliation and the job page read it
-- that way. A held payment stays where the money is (v1 escrow row, v2
-- 'captured', v3 'authorized').
--
-- Edge functions (wallet, bounty-payments) call fn_evaluate_release_hold before
-- they move anything, and refuse to cancel/refund a held bounty. For v1, where
-- the ledger write IS the money movement, a trigger on wallet_transactions
-- refuses a release or refund for a held bounty whatever the caller.
--
-- Radar results are kept in their own admin-only table, not on
-- wallet_transactions: users can read their own transaction rows, and a payer
-- must not be able to read the risk level Stripe gave their card.
--
-- DEPLOY ORDER: this migration, then the edge functions (they fail closed when
-- fn_evaluate_release_hold is missing, so deploying them first stops releases).
-- Rollback: supabase/rollbacks/{staging,production}/<same name>.down.sql, after
-- redeploying the previous edge functions.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Thresholds
-- ---------------------------------------------------------------------------
-- Owner-managed (SQL editor). Nobody writes it through the API: an account
-- that can approve releases should not also be able to switch the check off.
CREATE TABLE IF NOT EXISTS public.release_review_config (
  singleton            boolean       PRIMARY KEY DEFAULT true CHECK (singleton),
  hold_enabled         boolean       NOT NULL DEFAULT true,
  hold_min_amount      numeric(12,2) NOT NULL DEFAULT 100 CHECK (hold_min_amount >= 0),
  fast_release_minutes integer       NOT NULL DEFAULT 60  CHECK (fast_release_minutes >= 0),
  new_account_days     integer       NOT NULL DEFAULT 14  CHECK (new_account_days >= 0),
  radar_history_levels text[]        NOT NULL DEFAULT ARRAY['elevated', 'highest'],
  alert_min_amount     numeric(12,2) NOT NULL DEFAULT 250 CHECK (alert_min_amount >= 0),
  live_since           timestamptz   NOT NULL DEFAULT now(),
  updated_at           timestamptz   NOT NULL DEFAULT now()
);
INSERT INTO public.release_review_config (singleton) VALUES (true) ON CONFLICT DO NOTHING;

ALTER TABLE public.release_review_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.release_review_config FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.release_review_config TO authenticated, service_role;
DROP POLICY IF EXISTS release_review_config_admin_read ON public.release_review_config;
CREATE POLICY release_review_config_admin_read ON public.release_review_config
  FOR SELECT TO authenticated USING ((SELECT public.is_admin()));

-- ---------------------------------------------------------------------------
-- 2. Radar results, one row per Stripe charge (including blocked attempts)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_radar_outcomes (
  stripe_charge_id         text        PRIMARY KEY,
  user_id                  uuid        NOT NULL,
  stripe_payment_intent_id text,
  purpose                  text,
  amount                   numeric(12,2),
  outcome_type             text,
  risk_level               text,
  risk_score               integer,
  outcome_reason           text,
  charge_created_at        timestamptz,
  source                   text        NOT NULL DEFAULT 'webhook'
                                       CHECK (source IN ('webhook', 'release', 'backfill')),
  created_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_radar_outcomes_user_idx
  ON public.payment_radar_outcomes (user_id);
CREATE INDEX IF NOT EXISTS payment_radar_outcomes_intent_idx
  ON public.payment_radar_outcomes (stripe_payment_intent_id);

ALTER TABLE public.payment_radar_outcomes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_radar_outcomes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.payment_radar_outcomes TO authenticated, service_role;
DROP POLICY IF EXISTS payment_radar_outcomes_admin_read ON public.payment_radar_outcomes;
CREATE POLICY payment_radar_outcomes_admin_read ON public.payment_radar_outcomes
  FOR SELECT TO authenticated USING ((SELECT public.is_admin()));

CREATE OR REPLACE FUNCTION public.fn_record_radar_outcome(
  p_user_id           uuid,
  p_charge_id         text,
  p_payment_intent_id text,
  p_purpose           text,
  p_amount            numeric,
  p_outcome_type      text,
  p_risk_level        text,
  p_risk_score        integer,
  p_outcome_reason    text,
  p_charge_created_at timestamptz,
  p_source            text DEFAULT 'webhook'
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  INSERT INTO public.payment_radar_outcomes AS o
    (stripe_charge_id, user_id, stripe_payment_intent_id, purpose, amount,
     outcome_type, risk_level, risk_score, outcome_reason, charge_created_at, source)
  VALUES
    (p_charge_id, p_user_id, p_payment_intent_id, p_purpose, p_amount,
     p_outcome_type, p_risk_level, p_risk_score, p_outcome_reason, p_charge_created_at, p_source)
  ON CONFLICT (stripe_charge_id) DO UPDATE
    SET outcome_type   = COALESCE(EXCLUDED.outcome_type, o.outcome_type),
        risk_level     = COALESCE(EXCLUDED.risk_level, o.risk_level),
        risk_score     = COALESCE(EXCLUDED.risk_score, o.risk_score),
        outcome_reason = COALESCE(EXCLUDED.outcome_reason, o.outcome_reason),
        purpose        = COALESCE(o.purpose, EXCLUDED.purpose);
$$;

CREATE OR REPLACE FUNCTION public.fn_radar_rank(p_level text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE p_level
    WHEN 'highest'      THEN 4
    WHEN 'elevated'     THEN 3
    WHEN 'normal'       THEN 2
    WHEN 'not_assessed' THEN 1
    ELSE 0
  END;
$$;

-- "History" = any blocked charge, or any charge at a configured risk level.
CREATE OR REPLACE FUNCTION public.fn_radar_summary(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT jsonb_build_object(
    'worst_level', COALESCE(
      (SELECT o.risk_level FROM public.payment_radar_outcomes o
        WHERE o.user_id = p_user_id AND o.risk_level IS NOT NULL
        ORDER BY public.fn_radar_rank(o.risk_level) DESC LIMIT 1),
      'unknown'),
    'charges', (SELECT count(*) FROM public.payment_radar_outcomes o WHERE o.user_id = p_user_id),
    'blocked', (SELECT count(*) FROM public.payment_radar_outcomes o
                 WHERE o.user_id = p_user_id AND o.outcome_type = 'blocked'),
    'has_history', EXISTS (
      SELECT 1 FROM public.payment_radar_outcomes o, public.release_review_config c
       WHERE o.user_id = p_user_id
         AND (o.outcome_type = 'blocked' OR o.risk_level = ANY (c.radar_history_levels)))
  );
$$;

-- For the admin user page (not built yet): every deposit with its risk level,
-- plus the attempts that never became a deposit.
CREATE OR REPLACE FUNCTION public.admin_user_radar_history(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'admin_only' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'summary', public.fn_radar_summary(p_user_id),
    'deposits', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'transaction_id', wt.id, 'amount', wt.amount, 'created_at', wt.created_at,
               'risk_level', o.risk_level, 'risk_score', o.risk_score,
               'outcome_type', o.outcome_type) ORDER BY wt.created_at DESC)
        FROM public.wallet_transactions wt
        LEFT JOIN LATERAL (
          SELECT r.* FROM public.payment_radar_outcomes r
           WHERE r.stripe_payment_intent_id = wt.stripe_payment_intent_id
             AND r.outcome_type IS DISTINCT FROM 'blocked'
           ORDER BY r.charge_created_at DESC NULLS LAST LIMIT 1) o ON true
       WHERE wt.user_id = p_user_id AND wt.type::text = 'deposit'), '[]'::jsonb),
    'attempts', COALESCE((
      SELECT jsonb_agg(to_jsonb(r) - 'user_id' ORDER BY r.created_at DESC)
        FROM public.payment_radar_outcomes r WHERE r.user_id = p_user_id), '[]'::jsonb)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. The queue
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.release_reviews (
  id                        uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No FK: the record outlives the bounty and the accounts.
  bounty_id                 uuid          NOT NULL UNIQUE,
  rail                      text          NOT NULL CHECK (rail IN ('v1', 'v2', 'v3')),
  poster_id                 uuid          NOT NULL,
  hunter_id                 uuid          NOT NULL,
  gross_amount              numeric(12,2) NOT NULL,
  funded_at                 timestamptz,
  requested_at              timestamptz   NOT NULL DEFAULT now(),
  reasons                   text[]        NOT NULL,
  radar_risk_level          text          NOT NULL DEFAULT 'unknown',
  poster_radar              jsonb         NOT NULL DEFAULT '{}'::jsonb,
  hunter_radar              jsonb         NOT NULL DEFAULT '{}'::jsonb,
  poster_account_created_at timestamptz,
  hunter_account_created_at timestamptz,
  status                    text          NOT NULL DEFAULT 'release_pending'
                            CHECK (status IN ('release_pending', 'approved', 'rejected', 'superseded')),
  decided_by                uuid,
  decided_at                timestamptz,
  decision_reason           text,
  released_at               timestamptz,
  updated_at                timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS release_reviews_open_idx
  ON public.release_reviews (requested_at) WHERE status IN ('release_pending', 'rejected');

ALTER TABLE public.release_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.release_reviews FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.release_reviews TO authenticated, service_role;
DROP POLICY IF EXISTS release_reviews_admin_read ON public.release_reviews;
CREATE POLICY release_reviews_admin_read ON public.release_reviews
  FOR SELECT TO authenticated USING ((SELECT public.is_admin()));

-- ---------------------------------------------------------------------------
-- 4. Ops alerts
-- ---------------------------------------------------------------------------
-- One alert per bounty, ever (held or large), shown with the other ops alerts.
-- A held release stays "failing" until someone decides it. A large release that
-- went through is an event, not a condition, so it is inserted already cleared.
-- Never raises: paging must not undo a hold or fail a payment.
CREATE OR REPLACE FUNCTION public.fn_raise_release_alert(
  p_bounty_id uuid,
  p_amount    numeric,
  p_held      boolean,
  p_detail    jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_key     text := CASE WHEN p_held THEN 'release-held:' ELSE 'release-large:' END || p_bounty_id::text;
  v_summary text;
  v_id      uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM public.ops_alerts a
              WHERE a.alert_key IN ('release-held:' || p_bounty_id::text,
                                    'release-large:' || p_bounty_id::text)
                AND (a.alert_key = v_key OR NOT p_held)) THEN
    RETURN;
  END IF;

  v_summary := CASE WHEN p_held
    THEN format('Release of $%s held for review (bounty %s). Decide it in Admin > Release Reviews.',
                to_char(p_amount, 'FM999999990.00'), p_bounty_id)
    ELSE format('Release of $%s went through (bounty %s).',
                to_char(p_amount, 'FM999999990.00'), p_bounty_id)
  END;

  INSERT INTO public.ops_alerts (alert_key, severity, summary, detail, cleared_at, last_notified_at, notify_count)
  VALUES (v_key, 'high', v_summary,
          p_detail || jsonb_build_object('bounty_id', p_bounty_id, 'amount', p_amount),
          CASE WHEN p_held THEN NULL ELSE now() END, now(), 1)
  ON CONFLICT (alert_key) WHERE resolved_at IS NULL DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NOT NULL THEN
    PERFORM public.fn_notify_admins(
      'reconciliation_alert', 'high',
      CASE WHEN p_held THEN '[Ops] Release held: $' ELSE '[Ops] Large release: $' END
        || to_char(p_amount, 'FM999999990.00'),
      v_summary,
      jsonb_build_object('ops_alert', true, 'alertKey', v_key, 'alertId', v_id, 'bountyId', p_bounty_id));
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_raise_release_alert(%): %', p_bounty_id, SQLERRM;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_close_release_hold_alert(p_bounty_id uuid, p_by uuid, p_note text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  UPDATE public.ops_alerts
     SET resolved_at = now(), resolved_by = p_by, resolution_note = p_note
   WHERE alert_key = 'release-held:' || p_bounty_id::text AND resolved_at IS NULL;
$$;

-- ---------------------------------------------------------------------------
-- 5. The decision, called by the release endpoints before any money moves
-- ---------------------------------------------------------------------------
-- Returns {decision: 'release' | 'hold' | 'rejected', review_id?, reasons?}.
CREATE OR REPLACE FUNCTION public.fn_evaluate_release_hold(
  p_bounty_id uuid,
  p_poster_id uuid,
  p_hunter_id uuid,
  p_gross     numeric,
  p_funded_at timestamptz,
  p_rail      text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  c               public.release_review_config%ROWTYPE;
  r               public.release_reviews%ROWTYPE;
  v_reasons       text[] := '{}';
  v_poster_since  timestamptz;
  v_hunter_since  timestamptz;
  v_poster_radar  jsonb;
  v_hunter_radar  jsonb;
  v_worst         text;
  v_new_after     timestamptz;
BEGIN
  IF p_bounty_id IS NULL OR p_poster_id IS NULL OR p_hunter_id IS NULL
     OR p_gross IS NULL OR p_gross <= 0 THEN
    RAISE EXCEPTION 'release_hold_bad_input' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO c FROM public.release_review_config;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'release_review_config_missing' USING ERRCODE = 'P0002';
  END IF;

  -- An existing review decides, whatever the thresholds say now.
  SELECT * INTO r FROM public.release_reviews WHERE bounty_id = p_bounty_id FOR UPDATE;
  IF FOUND THEN
    IF r.status = 'approved' THEN
      IF r.hunter_id = p_hunter_id AND r.gross_amount = round(p_gross, 2) THEN
        RETURN jsonb_build_object('decision', 'release', 'review_id', r.id);
      END IF;
      -- The approval was for a different payee or amount.
      UPDATE public.release_reviews
         SET status = 'release_pending', hunter_id = p_hunter_id, gross_amount = p_gross,
             reasons = ARRAY['terms_changed_after_approval'], decided_by = NULL,
             decided_at = NULL, decision_reason = NULL, released_at = NULL, updated_at = now()
       WHERE id = r.id;
      RETURN jsonb_build_object('decision', 'hold', 'review_id', r.id);
    END IF;
    RETURN jsonb_build_object(
      'decision', CASE WHEN r.status = 'rejected' THEN 'rejected' ELSE 'hold' END,
      'review_id', r.id);
  END IF;

  IF c.hold_enabled AND p_gross >= c.hold_min_amount THEN
    IF p_funded_at IS NULL THEN
      v_reasons := v_reasons || 'funding_time_unknown'::text;
    ELSIF now() - p_funded_at <= make_interval(mins => c.fast_release_minutes) THEN
      v_reasons := v_reasons || 'released_soon_after_funding'::text;
    END IF;
  END IF;

  -- auth.users, not profiles: the account holder cannot rewrite it.
  SELECT u.created_at INTO v_poster_since FROM auth.users u WHERE u.id = p_poster_id;
  SELECT u.created_at INTO v_hunter_since FROM auth.users u WHERE u.id = p_hunter_id;
  v_poster_radar := public.fn_radar_summary(p_poster_id);
  v_hunter_radar := public.fn_radar_summary(p_hunter_id);

  IF c.hold_enabled AND p_gross >= c.hold_min_amount THEN
    v_new_after := now() - make_interval(days => c.new_account_days);
    -- An account with no auth row counts as new.
    IF COALESCE(v_poster_since, now()) > v_new_after
       AND COALESCE(v_hunter_since, now()) > v_new_after
       AND ((v_poster_radar ->> 'has_history')::boolean
            OR (v_hunter_radar ->> 'has_history')::boolean) THEN
      v_reasons := v_reasons || 'new_accounts_with_radar_history'::text;
    END IF;
  END IF;

  IF cardinality(v_reasons) = 0 THEN
    IF p_gross >= c.alert_min_amount THEN
      PERFORM public.fn_raise_release_alert(p_bounty_id, round(p_gross, 2), false,
        jsonb_build_object('rail', p_rail, 'poster_id', p_poster_id, 'hunter_id', p_hunter_id));
    END IF;
    RETURN jsonb_build_object('decision', 'release');
  END IF;

  v_worst := CASE
    WHEN public.fn_radar_rank(v_poster_radar ->> 'worst_level')
         >= public.fn_radar_rank(v_hunter_radar ->> 'worst_level')
    THEN v_poster_radar ->> 'worst_level'
    ELSE v_hunter_radar ->> 'worst_level'
  END;

  INSERT INTO public.release_reviews
    (bounty_id, rail, poster_id, hunter_id, gross_amount, funded_at, reasons,
     radar_risk_level, poster_radar, hunter_radar,
     poster_account_created_at, hunter_account_created_at)
  VALUES
    (p_bounty_id, p_rail, p_poster_id, p_hunter_id, p_gross, p_funded_at, v_reasons,
     v_worst, v_poster_radar, v_hunter_radar, v_poster_since, v_hunter_since)
  ON CONFLICT (bounty_id) DO NOTHING
  RETURNING * INTO r;

  IF r.id IS NULL THEN
    -- A concurrent request created it first.
    SELECT * INTO r FROM public.release_reviews WHERE bounty_id = p_bounty_id;
  ELSE
    PERFORM public.fn_raise_release_alert(p_bounty_id, r.gross_amount, true,
      jsonb_build_object('rail', p_rail, 'review_id', r.id, 'reasons', to_jsonb(v_reasons),
                         'radar_risk_level', v_worst));
  END IF;

  RETURN jsonb_build_object('decision', 'hold', 'review_id', r.id, 'reasons', to_jsonb(v_reasons));
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Backstop: a held v1 bounty cannot be released or refunded
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_guard_held_settlement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_status text;
BEGIN
  IF NEW.status::text NOT IN ('pending', 'completed') THEN
    RETURN NEW;
  END IF;
  SELECT status INTO v_status FROM public.release_reviews WHERE bounty_id = NEW.bounty_id;
  IF v_status IS NULL OR v_status IN ('approved', 'superseded') THEN
    RETURN NEW;
  END IF;

  -- An admin settling a dispute is itself the human decision.
  IF NEW.metadata ? 'dispute_id' THEN
    UPDATE public.release_reviews
       SET status = 'superseded', decision_reason = 'settled by dispute resolution',
           decided_at = now(), updated_at = now()
     WHERE bounty_id = NEW.bounty_id;
    PERFORM public.fn_close_release_hold_alert(NEW.bounty_id, NULL, 'settled by dispute resolution');
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'release_held_for_review'
    USING ERRCODE = '42501',
          DETAIL = 'This bounty''s payment is held for review.';
END;
$$;

DROP TRIGGER IF EXISTS trg_wallet_tx_guard_held_settlement ON public.wallet_transactions;
CREATE TRIGGER trg_wallet_tx_guard_held_settlement
  BEFORE INSERT OR UPDATE OF status ON public.wallet_transactions
  FOR EACH ROW
  WHEN (NEW.bounty_id IS NOT NULL AND (NEW.type::text = 'release' OR NEW.type::text = 'refund'))
  EXECUTE FUNCTION public.fn_guard_held_settlement();

-- Large v1 releases that never pass fn_evaluate_release_hold (dispute
-- resolution) still alert. fn_raise_release_alert de-duplicates.
CREATE OR REPLACE FUNCTION public.fn_alert_large_wallet_release()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_gross numeric;
  v_min   numeric;
BEGIN
  BEGIN
    v_gross := abs(NEW.amount) + COALESCE((NEW.metadata ->> 'platform_fee')::numeric, 0);
    SELECT alert_min_amount INTO v_min FROM public.release_review_config;
    IF v_gross >= v_min THEN
      PERFORM public.fn_raise_release_alert(NEW.bounty_id, round(v_gross, 2), false,
        jsonb_build_object('rail', 'v1', 'transaction_id', NEW.id));
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'fn_alert_large_wallet_release(%): %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_wallet_tx_alert_large_release ON public.wallet_transactions;
CREATE TRIGGER trg_wallet_tx_alert_large_release
  AFTER INSERT OR UPDATE OF status ON public.wallet_transactions
  FOR EACH ROW
  WHEN (NEW.bounty_id IS NOT NULL AND NEW.type::text = 'release' AND NEW.status::text = 'completed')
  EXECUTE FUNCTION public.fn_alert_large_wallet_release();

-- ---------------------------------------------------------------------------
-- 7. Admin decisions
-- ---------------------------------------------------------------------------
ALTER TABLE public.admin_action_log
  DROP CONSTRAINT IF EXISTS admin_action_log_action_type_check;
ALTER TABLE public.admin_action_log
  ADD CONSTRAINT admin_action_log_action_type_check CHECK (action_type = ANY (ARRAY[
    'force_retry_withdrawal',
    'manual_balance_adjustment',
    'mark_externally_settled_withdrawal',
    'reverse_stripe_transfer',
    'run_stripe_balance_sync',
    'acknowledge_reconciliation_finding',
    'account_status_change',
    'role_change',
    'id_verification_review',
    -- Added by other migrations that may be applied before or after this one.
    'clear_earnings_hold',
    'correction_note',
    'release_review_approve',
    'release_review_reject'
  ]::text[]));

-- Approve records the decision; the release endpoint then runs its normal
-- release. Called by that endpoint with the id from the verified token.
CREATE OR REPLACE FUNCTION public.fn_approve_release_review(
  p_review_id uuid,
  p_admin_id  uuid,
  p_bounty_id uuid,
  p_rails     text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  r public.release_reviews%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM auth.users u
     WHERE u.id = p_admin_id
       AND u.raw_app_meta_data ->> 'role' = 'admin'
       AND u.deleted_at IS NULL
       AND (u.banned_until IS NULL OR u.banned_until <= now())
  ) THEN
    RAISE EXCEPTION 'admin_only' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO r FROM public.release_reviews WHERE id = p_review_id FOR UPDATE;
  IF NOT FOUND OR r.bounty_id <> p_bounty_id OR NOT (r.rail = ANY (p_rails)) THEN
    RAISE EXCEPTION 'release_review_not_found' USING ERRCODE = 'P0002';
  END IF;
  -- Nobody approves their own money.
  IF p_admin_id IN (r.poster_id, r.hunter_id) THEN
    RAISE EXCEPTION 'release_review_own_bounty' USING ERRCODE = '42501';
  END IF;
  IF r.status = 'superseded' OR r.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'release_review_already_settled' USING ERRCODE = '55000';
  END IF;

  -- Already approved but the release did not finish: let it run again.
  IF r.status <> 'approved' THEN
    UPDATE public.release_reviews
       SET status = 'approved', decided_by = p_admin_id, decided_at = now(),
           decision_reason = 'approved after review', updated_at = now()
     WHERE id = r.id;

    INSERT INTO public.admin_action_log
      (admin_user_id, action_type, target_user_id, amount, reason, result, metadata)
    VALUES
      (p_admin_id, 'release_review_approve', r.hunter_id, r.gross_amount,
       'approved after review', 'success',
       jsonb_build_object('review_id', r.id, 'bounty_id', r.bounty_id, 'poster_id', r.poster_id,
                          'previous_status', r.status, 'reasons', to_jsonb(r.reasons)));
    PERFORM public.fn_close_release_hold_alert(r.bounty_id, p_admin_id, 'release approved');
  END IF;

  RETURN jsonb_build_object('poster_id', r.poster_id, 'hunter_id', r.hunter_id, 'rail', r.rail);
END;
$$;

-- After an approved release has gone out, do what the poster's own approval
-- would have done next: approve the submitted work and, for v1 (settled
-- already), complete the bounty. v2/v3 complete when Stripe confirms (below).
CREATE OR REPLACE FUNCTION public.fn_finish_reviewed_release(p_review_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  r public.release_reviews%ROWTYPE;
BEGIN
  UPDATE public.release_reviews
     SET released_at = now(), updated_at = now()
   WHERE id = p_review_id AND status = 'approved' AND released_at IS NULL
  RETURNING * INTO r;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE public.completion_submissions s
     SET status = 'approved', reviewed_at = now()
   WHERE s.id = (SELECT x.id FROM public.completion_submissions x
                  WHERE x.bounty_id = r.bounty_id
                  ORDER BY x.submitted_at DESC NULLS LAST LIMIT 1)
     AND s.status = 'pending';

  IF r.rail = 'v1' THEN
    UPDATE public.bounties SET status = 'completed', completed_at = now()
     WHERE id = r.bounty_id AND status = 'in_progress';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_complete_reviewed_bounty_on_settlement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  BEGIN
    IF EXISTS (SELECT 1 FROM public.release_reviews
                WHERE bounty_id = NEW.bounty_id AND status = 'approved') THEN
      UPDATE public.bounties SET status = 'completed', completed_at = now()
       WHERE id = NEW.bounty_id AND status = 'in_progress';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    -- Never fail Stripe's confirmation over the job's status.
    RAISE WARNING 'fn_complete_reviewed_bounty_on_settlement(%): %', NEW.bounty_id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_bounty_payments_complete_reviewed ON public.bounty_payments;
CREATE TRIGGER trg_bounty_payments_complete_reviewed
  AFTER UPDATE OF status ON public.bounty_payments
  FOR EACH ROW WHEN (NEW.status = 'released')
  EXECUTE FUNCTION public.fn_complete_reviewed_bounty_on_settlement();

DROP TRIGGER IF EXISTS trg_bounty_v3_funding_complete_reviewed ON public.bounty_v3_funding;
CREATE TRIGGER trg_bounty_v3_funding_complete_reviewed
  AFTER UPDATE OF state ON public.bounty_v3_funding
  FOR EACH ROW WHEN (NEW.state = 'released')
  EXECUTE FUNCTION public.fn_complete_reviewed_bounty_on_settlement();

-- Reject keeps the money where it is. No refund, no ledger row.
CREATE OR REPLACE FUNCTION public.admin_reject_release_review(p_review_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  r        public.release_reviews%ROWTYPE;
  v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'admin_only' USING ERRCODE = '42501';
  END IF;
  IF length(v_reason) < 3 THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO r FROM public.release_reviews WHERE id = p_review_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'release_review_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF r.status <> 'release_pending' THEN
    RAISE EXCEPTION 'release_review_already_decided' USING ERRCODE = '55000';
  END IF;

  UPDATE public.release_reviews
     SET status = 'rejected', decided_by = auth.uid(), decided_at = now(),
         decision_reason = left(v_reason, 500), updated_at = now()
   WHERE id = r.id;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, amount, reason, result, metadata)
  VALUES
    (auth.uid(), 'release_review_reject', r.hunter_id, r.gross_amount,
     left(v_reason, 500), 'success',
     jsonb_build_object('review_id', r.id, 'bounty_id', r.bounty_id, 'poster_id', r.poster_id,
                        'reasons', to_jsonb(r.reasons)));
  PERFORM public.fn_close_release_hold_alert(r.bounty_id, auth.uid(), 'release rejected');
END;
$$;

-- Everything still needing attention, then the recently finished.
CREATE OR REPLACE FUNCTION public.admin_release_reviews()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'admin_only' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(x.item ORDER BY x.rank, x.requested_at DESC)
      FROM (
        SELECT CASE
                 WHEN r.status = 'release_pending' THEN 0
                 WHEN r.status = 'approved' AND r.released_at IS NULL THEN 1
                 WHEN r.status = 'rejected' THEN 2
                 ELSE 3
               END AS rank,
               r.requested_at,
               to_jsonb(r) || jsonb_build_object(
                 'bounty_title', b.title,
                 'poster_name', COALESCE(pp.username, pp.display_name),
                 'hunter_name', COALESCE(hp.username, hp.display_name)) AS item
          FROM public.release_reviews r
          LEFT JOIN public.bounties b ON b.id = r.bounty_id
          LEFT JOIN public.profiles pp ON pp.id = r.poster_id
          LEFT JOIN public.profiles hp ON hp.id = r.hunter_id
         ORDER BY 1, r.requested_at DESC
         LIMIT 100
      ) x), '[]'::jsonb);
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Grants (Supabase grants EXECUTE to anon/authenticated on creation)
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fn_record_radar_outcome(uuid, text, text, text, numeric, text, text, integer, text, timestamptz, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_radar_rank(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_radar_summary(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_raise_release_alert(uuid, numeric, boolean, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_close_release_hold_alert(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_evaluate_release_hold(uuid, uuid, uuid, numeric, timestamptz, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_guard_held_settlement() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_alert_large_wallet_release() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_approve_release_review(uuid, uuid, uuid, text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_finish_reviewed_release(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_complete_reviewed_bounty_on_settlement() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_user_radar_history(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_reject_release_review(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_release_reviews() FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.fn_record_radar_outcome(uuid, text, text, text, numeric, text, text, integer, text, timestamptz, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_evaluate_release_hold(uuid, uuid, uuid, numeric, timestamptz, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_approve_release_review(uuid, uuid, uuid, text[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_finish_reviewed_release(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_user_radar_history(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reject_release_review(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_release_reviews() TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
