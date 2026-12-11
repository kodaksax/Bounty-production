-- admin_marketplace_overview(): escrow_held now reads the one held-money
-- definition, fn_admin_held_money() (20261208025750).
--
-- Admin Operations Audit 2026-12-01: DATA-02 / FIN-13. The Command Center's
-- escrow_held was a third "money held" figure ($291.35 on 12-01): per-bounty
-- escrow - release - refund over every bounty, which counted platform fee
-- residue as held and left out v2 Stripe money. The app no longer reads this
-- RPC (the Command Center calls admin_overview()), but older admin builds do,
-- so it stays and is made to agree. It has no class parameter, so this is the
-- all-class total.
--
-- Everything else in the body is the live definition, copied unchanged
-- (pg_get_functiondef on staging and prod, identical md5 89a6104e... on
-- 2026-12-08). CREATE OR REPLACE keeps the owner and grants.
--
-- Rollback: supabase/rollbacks/{staging,production}/20261208030214_marketplace_overview_shared_held.down.sql
-- (the live definition before this migration).

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_marketplace_overview(p_since timestamp with time zone DEFAULT (now() - '24:00:00'::interval))
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v jsonb;
  v_since timestamptz := COALESCE(p_since, now() - interval '24 hours');
BEGIN
  PERFORM public.admin_assert_role();

  SELECT jsonb_build_object(
    'since', v_since,
    'generated_at', now(),

    'new_bounties', (SELECT count(*) FROM public.bounties WHERE created_at >= v_since),
    'applications', (SELECT count(*) FROM public.bounty_events
                      WHERE event_type = 'application.submitted' AND occurred_at >= v_since),
    'accepts',      (SELECT count(*) FROM public.bounty_events
                      WHERE event_type = 'bounty.accepted' AND occurred_at >= v_since),
    'completions',  (SELECT count(*) FROM public.bounty_events
                      WHERE event_type = 'bounty.completed' AND occurred_at >= v_since),

    'new_posters', (
      SELECT count(*) FROM (
        SELECT actor_id, min(occurred_at) AS first_at
        FROM public.bounty_events
        WHERE event_type = 'bounty.posted' AND actor_id IS NOT NULL
        GROUP BY actor_id
      ) f WHERE f.first_at >= v_since),
    'new_hunters', (
      SELECT count(*) FROM (
        SELECT actor_id, min(occurred_at) AS first_at
        FROM public.bounty_events
        WHERE event_type = 'application.submitted' AND actor_id IS NOT NULL
        GROUP BY actor_id
      ) f WHERE f.first_at >= v_since),
    'new_signups', (SELECT count(*) FROM public.profiles
                     WHERE created_at >= v_since AND deleted_at IS NULL),

    'completed_gmv', COALESCE((
      SELECT sum(f.amount) FROM public.admin_bounty_financial_state f
      JOIN public.bounties b ON b.id = f.bounty_id
      WHERE f.marketplace_status = 'completed' AND NOT f.is_for_honor
        AND COALESCE(b.completed_at AT TIME ZONE 'UTC', b.updated_at) >= v_since), 0),
    'verified_gmv', COALESCE((
      SELECT sum(f.amount) FROM public.admin_bounty_financial_state f
      JOIN public.bounties b ON b.id = f.bounty_id
      WHERE f.marketplace_status = 'completed' AND NOT f.is_for_honor AND f.stripe_confirmed
        AND COALESCE(b.completed_at AT TIME ZONE 'UTC', b.updated_at) >= v_since), 0),
    'completed_gmv_lifetime', COALESCE((
      SELECT sum(amount) FROM public.admin_bounty_financial_state
      WHERE marketplace_status = 'completed' AND NOT is_for_honor), 0),
    'verified_gmv_lifetime', COALESCE((
      SELECT sum(amount) FROM public.admin_bounty_financial_state
      WHERE marketplace_status = 'completed' AND NOT is_for_honor AND stripe_confirmed), 0),
    -- Was: sum(escrow_amount - LEAST(escrow_amount, release_amount + refund_amount))
    -- over admin_bounty_financial_state. See the header.
    'escrow_held', COALESCE((SELECT sum(h.held) FROM public.fn_admin_held_money() h), 0),

    'pending_financial_events', (
      (SELECT count(*) FROM public.wallet_transactions WHERE status::text = 'pending')
      + (SELECT count(*) FROM public.admin_bounty_financial_state
          WHERE marketplace_status = 'completed'
            AND financial_status IN ('released_unverified', 'release_pending', 'completed_unfunded'))),
    'unverified_completions', (
      SELECT count(*) FROM public.admin_bounty_financial_state
      WHERE marketplace_status = 'completed' AND NOT is_for_honor AND NOT stripe_confirmed),

    'payout_failures', (
      SELECT count(*) FROM public.bounty_events
      WHERE occurred_at >= v_since
        AND event_type IN ('payout.failed', 'stripe.payout.failed', 'stripe.transfer.failed')),
    'payout_failures_lifetime', (
      SELECT count(*) FROM public.bounty_events
      WHERE event_type IN ('payout.failed', 'stripe.payout.failed', 'stripe.transfer.failed')),

    'suspicious_listings', (SELECT count(*) FROM public.admin_suspicious_listings()),
    'suspicious_applications', (SELECT count(*) FROM public.admin_suspicious_applications()),

    'open_disputes', (SELECT count(*) FROM public.bounty_disputes
                       WHERE status::text IN ('open', 'pending', 'under_review', 'escalated')),
    'pending_reports', (SELECT count(*) FROM public.reports WHERE status = 'pending'),
    'pending_withdrawals', (SELECT count(*) FROM public.wallet_transactions
                             WHERE type::text = 'withdrawal' AND status::text = 'pending'),
    'unprocessed_webhooks', (SELECT count(*) FROM public.stripe_events
                              WHERE COALESCE(processed, false) = false
                                AND created_at < now() - interval '1 hour'),
    'failed_webhooks', (SELECT count(*) FROM public.stripe_events WHERE status = 'failed'),
    'open_anomalies', (SELECT count(*) FROM public.admin_financial_anomalies())
  ) INTO v;

  RETURN v;
END;
$function$;

COMMIT;
