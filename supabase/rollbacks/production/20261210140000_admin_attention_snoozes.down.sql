-- Rollback for 20261210140000_admin_attention_snoozes.sql. Run after the
-- admin_needs_attention rollback. admin_action_log is append-only: if any
-- 'attention_snoozed' rows exist, the old CHECK cannot be restored, so this
-- leaves the widened CHECK in place and says so.
BEGIN;
DROP FUNCTION IF EXISTS public.admin_snooze_attention_item(text, text, integer);
DROP TABLE IF EXISTS public.admin_attention_snoozes;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.admin_action_log WHERE action_type = 'attention_snoozed') THEN
    RAISE NOTICE 'attention_snoozed rows exist in admin_action_log; keeping the widened action_type CHECK';
    RETURN;
  END IF;
  ALTER TABLE public.admin_action_log DROP CONSTRAINT admin_action_log_action_type_check;
  ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check
    CHECK (action_type = ANY (ARRAY['force_retry_withdrawal', 'manual_balance_adjustment',
      'mark_externally_settled_withdrawal', 'reverse_stripe_transfer', 'run_stripe_balance_sync',
      'acknowledge_reconciliation_finding', 'account_status_change', 'role_change',
      'id_verification_review', 'clear_earnings_hold', 'correction_note',
      'release_review_approve', 'release_review_reject']));
END $$;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261210140000';
COMMIT;
