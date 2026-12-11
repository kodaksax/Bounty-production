-- DOWN for 20261211150000_admin_action_log_decision_types. Run after the
-- downs of 150200..150700 (they stop writing these types).
-- admin_action_log is append-only: if any row already uses a new type the
-- wide CHECK stays and a NOTICE says so.
DO $$
DECLARE
  v_new text[] := ARRAY['support_case_assigned', 'support_case_note', 'support_case_replied',
    'support_case_resolved', 'report_decision', 'block_removed', 'warning_revoked',
    'threshold_changed', 'trust_review_updated', 'cancellation_approved'];
  v_types text[] := ARRAY['force_retry_withdrawal', 'manual_balance_adjustment',
    'mark_externally_settled_withdrawal', 'reverse_stripe_transfer', 'run_stripe_balance_sync',
    'acknowledge_reconciliation_finding', 'account_status_change', 'role_change',
    'id_verification_review', 'clear_earnings_hold', 'correction_note',
    'release_review_approve', 'release_review_reject', 'attention_snoozed', 'admin_nudge_sent'];
BEGIN
  IF EXISTS (SELECT 1 FROM public.admin_action_log WHERE action_type = ANY (v_new)) THEN
    RAISE NOTICE 'admin_action_log already has rows of the new types; keeping the widened action_type CHECK';
    RETURN;
  END IF;
  ALTER TABLE public.admin_action_log DROP CONSTRAINT admin_action_log_action_type_check;
  EXECUTE format('ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check CHECK (action_type = ANY (%L::text[]))', v_types);
END $$;
