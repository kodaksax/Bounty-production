-- Read-only checks to run on PRODUCTION (xwlwqzzphmmhghiqvkeu) before
-- 20261128200000_notify_offers_not_chosen.sql goes anywhere near it.
-- Every statement is a SELECT. Run them one at a time: a table that doesn't
-- exist on production fails only its own statement.

-- ─── 1. Does production have SBA-09's hold? ─────────────────────────────────
SELECT
  EXISTS (SELECT 1 FROM pg_trigger
          WHERE tgrelid = 'public.notifications_outbox'::regclass
            AND tgname = 'aa_hold_hunter_closure_notices' AND tgenabled <> 'D')      AS hold_trigger_enabled,
  to_regprocedure('public.fn_hold_hunter_closure_notice()') IS NOT NULL             AS hold_function,
  to_regclass('public.hunter_closure_items') IS NOT NULL                             AS closure_items_table,
  to_regprocedure('public.fn_send_hunter_closure_digests(boolean,integer)') IS NOT NULL AS digest_function,
  EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'hunter-closure-digest-hourly' AND active) AS digest_cron_active,
  EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261020090000') AS sba09_ledger_row,
  EXISTS (SELECT 1 FROM pg_trigger
          WHERE tgrelid = 'public.bounties'::regclass
            AND tgname = 'trg_bounties_reject_pending_requests_on_close' AND tgenabled <> 'D') AS close_trigger_enabled;

-- ─── 2. Hires in the last 90 days: was the chosen offer swept? Was the ─────
--        chosen helper told "Application no longer available"?
--   chosen_offer_swept       chosen offer accepted but rejection_source = system_bounty_closed
--   chosen_told_in_app       an application_bounty_closed in-app row for the chosen helper on that job
--   chosen_told_in_app_unread  ... still counting toward their badge (no SBA-09 hold: stored unread)
--   chosen_told_outbox       an application_bounty_closed outbox row for them (only stored without the hold)
--   chosen_told_outbox_sent  ... that process-notification sent (push attempted, and email per prefs)
--   chosen_got_acceptance    an acceptance outbox row for that job (the "you were chosen" notice)
WITH hires AS (
  SELECT b.id AS bounty_id, b.accepted_by, br.id AS request_id, br.rejection_source,
         COALESCE(br.accepted_at, br.updated_at) AS hired_at, COALESCE(b.is_test, false) AS is_test
  FROM public.bounties b
  JOIN public.bounty_requests br ON br.id = b.accepted_request_id
  WHERE COALESCE(br.accepted_at, br.updated_at) > now() - interval '90 days'
)
SELECT
  count(*)                                                                    AS hires,
  count(*) FILTER (WHERE NOT is_test)                                         AS real_hires,
  count(*) FILTER (WHERE rejection_source = 'system_bounty_closed')           AS chosen_offer_swept,
  count(*) FILTER (WHERE rejection_source = 'system_bounty_closed' AND NOT is_test) AS chosen_offer_swept_real,
  count(*) FILTER (WHERE EXISTS (
    SELECT 1 FROM public.notifications n
    WHERE n.user_id = h.accepted_by AND n.type = 'application_bounty_closed'
      AND n.data ->> 'bountyId' = h.bounty_id::text))                         AS chosen_told_in_app,
  count(*) FILTER (WHERE EXISTS (
    SELECT 1 FROM public.notifications n
    WHERE n.user_id = h.accepted_by AND n.type = 'application_bounty_closed'
      AND n.data ->> 'bountyId' = h.bounty_id::text AND n.read = false))      AS chosen_told_in_app_unread,
  count(*) FILTER (WHERE EXISTS (
    SELECT 1 FROM public.notifications_outbox o
    WHERE o.bounty_id = h.bounty_id::text AND o.data ->> 'type' = 'application_bounty_closed'
      AND o.recipients ? h.accepted_by::text))                                AS chosen_told_outbox,
  count(*) FILTER (WHERE EXISTS (
    SELECT 1 FROM public.notifications_outbox o
    WHERE o.bounty_id = h.bounty_id::text AND o.data ->> 'type' = 'application_bounty_closed'
      AND o.recipients ? h.accepted_by::text AND o.status = 'sent'))          AS chosen_told_outbox_sent,
  count(*) FILTER (WHERE EXISTS (
    SELECT 1 FROM public.notifications_outbox o
    WHERE o.bounty_id = h.bounty_id::text AND o.data ->> 'type' = 'acceptance'
      AND o.recipients ? h.accepted_by::text))                                AS chosen_got_acceptance
FROM hires h;

-- ─── 3. The same, with push tickets: a push that actually went to Expo ─────
--        (push_receipt_tickets, from the push-receipt fallback work).
WITH hires AS (
  SELECT b.id AS bounty_id, b.accepted_by
  FROM public.bounties b
  JOIN public.bounty_requests br ON br.id = b.accepted_request_id
  WHERE COALESCE(br.accepted_at, br.updated_at) > now() - interval '90 days'
)
SELECT count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM public.notifications_outbox o
         JOIN public.push_receipt_tickets t ON t.outbox_id = o.id AND t.user_id = h.accepted_by
         WHERE o.bounty_id = h.bounty_id::text AND o.data ->> 'type' = 'application_bounty_closed'))
         AS chosen_told_by_push_ticket
FROM hires h;

-- ─── 4. The type list: production live vs the migration's list ─────────────
-- The migration REPLACES notifications_type_check with the repo's list plus
-- offer_not_chosen. live_not_in_migration types would be dropped, and the
-- ADD CONSTRAINT fails if rows_now > 0 for any of them.
WITH migration_list(t) AS (
  SELECT unnest(ARRAY[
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
    'moderation_alert',
    'offer_not_chosen'])
),
live(t) AS (
  SELECT m[1]
  FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''::text', 'g') AS m
  WHERE c.conrelid = 'public.notifications'::regclass AND c.conname = 'notifications_type_check'
)
SELECT 'live_not_in_migration' AS side, l.t,
       (SELECT count(*) FROM public.notifications n WHERE n.type = l.t) AS rows_now
FROM live l WHERE l.t NOT IN (SELECT t FROM migration_list)
UNION ALL
SELECT 'migration_not_live', m.t, NULL FROM migration_list m WHERE m.t NOT IN (SELECT t FROM live)
UNION ALL
SELECT 'rows_with_types_outside_migration', n.type, count(*)
FROM public.notifications n WHERE n.type NOT IN (SELECT t FROM migration_list) GROUP BY n.type;

-- ─── 5. Do production's live bodies match what the migration replaces? ─────
-- The migration and its rollback assume staging's 2026-11-28 bodies. Compare
-- these by eye (or md5) with the rollback file before applying.
SELECT p.proname, md5(pg_get_functiondef(p.oid)) AS body_md5
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('fn_reject_pending_requests_on_bounty_close', 'fn_hold_hunter_closure_notice',
                    'handle_bounty_request_notification', 'fn_accept_bounty_request')
ORDER BY 1;
