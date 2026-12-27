-- #1238: a bell entry for "Payout setup complete".
--
-- When a hunter finishes payout setup and an approved payment was waiting for
-- them, the webhook told them by push and email only: this type was not in
-- notifications_type_check, so the notice was sent with skipInApp and someone
-- who missed the push had nothing to come back to.
--
-- Adds 'payout_setup_complete' to the check. The webhook half stops skipping
-- the bell. Either can go first: until this is applied the bell insert is
-- refused and recorded on the outbox row, and push and email still go out.
--
-- Rollback: supabase/rollbacks/production/20261227130000_payout_setup_complete_bell.down.sql
-- Checked by scripts/verify-payout-setup-complete-bell-pglite.mjs.

BEGIN;

-- The full list, as the repo's rebuilds do (notifications-type-check-migrations
-- .test.ts): 20261223210000_rehire_invite.sql's list plus
-- 'payout_setup_complete'. Fail closed: if the database being migrated allows
-- a type this list lacks, stop and name it instead of dropping it.
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(m[1], ', ') INTO v_missing
    FROM pg_constraint c,
         regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''::text', 'g') AS m
   WHERE c.conrelid = 'public.notifications'::regclass AND c.conname = 'notifications_type_check'
     AND NOT (m[1] = ANY (ARRAY['application', 'acceptance', 'completion', 'payment', 'message', 'follow', 'cancellation_request', 'cancellation_accepted', 'cancellation_rejected', 'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated', 'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed', 'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled', 'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge', 'application_pending_reminder', 'application_expired', 'rating_reminder', 'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest', 'proof_consent_request', 'moderation_alert', 'offer_not_chosen', 'support_reply', 'call_missed', 'call_incoming', 'admin_nudge', 'account_restored', 'support_case_reply', 'rehire_invite', 'payout_setup_complete']));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'payout setup bell: notifications_type_check here allows types this rebuild would drop: %', v_missing;
  END IF;
END $$;

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY['application', 'acceptance', 'completion', 'payment', 'message', 'follow', 'cancellation_request', 'cancellation_accepted', 'cancellation_rejected', 'dispute_created', 'dispute_resolved', 'workflow_dispute_created', 'stale_bounty', 'stale_bounty_cancelled', 'stale_bounty_reposted', 'update', 'review_needed', 'balance_update', 'bounty_nearby', 'bounty_expiry', 'dispute_escalated', 'account_warning', 'account_restricted', 'payout_paid', 'payout_failed', 'payout_canceled', 'withdrawal_reversed', 'bank_disconnected', 'payout_method_changed', 'verification_submitted', 'verification_verified', 'verification_rejected', 'verification_canceled', 'marketing_promo', 'reconciliation_alert', 'reconciliation_digest', 'bounty_quality_nudge', 'application_pending_reminder', 'application_expired', 'rating_reminder', 'application_bounty_closed', 'payout_setup_required', 'release_waiting_on_hunter', 'bounty_location_nudge', 'application_closure_digest', 'proof_consent_request', 'moderation_alert', 'offer_not_chosen', 'support_reply', 'call_missed', 'call_incoming', 'admin_nudge', 'account_restored', 'support_case_reply', 'rehire_invite', 'payout_setup_complete']));

COMMIT;
