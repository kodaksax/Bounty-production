-- Rollback for 20261211130100_admin_send_nudge.sql. Run before the
-- 20261211130000 rollback. Drops the nudge RPCs and table. admin_action_log is
-- append-only: if any 'admin_nudge_sent' rows exist the widened CHECK stays,
-- and a NOTICE says so. Bell and outbox rows already sent are left as they are.
BEGIN;
DROP FUNCTION IF EXISTS public.admin_send_nudge(uuid, uuid, text, text);
DROP FUNCTION IF EXISTS public.admin_nudge_options(uuid);
DROP FUNCTION IF EXISTS public.admin_nudge_history(uuid[]);
DROP FUNCTION IF EXISTS public.fn_admin_nudge_compose(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.fn_admin_nudge_outcome(uuid, uuid, uuid);
DROP TABLE IF EXISTS public.admin_nudges;
DO $$
DECLARE
  v_types text[] := ARRAY['force_retry_withdrawal', 'manual_balance_adjustment',
    'mark_externally_settled_withdrawal', 'reverse_stripe_transfer', 'run_stripe_balance_sync',
    'acknowledge_reconciliation_finding', 'account_status_change', 'role_change',
    'id_verification_review', 'clear_earnings_hold', 'correction_note',
    'release_review_approve', 'release_review_reject'];
BEGIN
  IF EXISTS (SELECT 1 FROM public.admin_action_log WHERE action_type = 'admin_nudge_sent') THEN
    RAISE NOTICE 'admin_nudge_sent rows exist in admin_action_log; keeping the widened action_type CHECK';
    RETURN;
  END IF;
  -- Keep attention_snoozed if 20261210140000 is applied here.
  IF to_regclass('public.admin_attention_snoozes') IS NOT NULL THEN
    v_types := v_types || 'attention_snoozed'::text;
  END IF;
  ALTER TABLE public.admin_action_log DROP CONSTRAINT admin_action_log_action_type_check;
  EXECUTE format('ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check CHECK (action_type = ANY (%L::text[]))', v_types);
END $$;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261211130100';
COMMIT;
