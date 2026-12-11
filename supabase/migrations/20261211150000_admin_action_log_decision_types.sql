-- Admin decisions that leave a record (SEC-07, OBS-08, COM-03, COM-04).
--
-- Widens admin_action_log.action_type for the decisions the console makes
-- from this change on:
--   support_case_assigned / support_case_note / support_case_replied /
--   support_case_resolved              20261211150200 (Support inbox)
--   report_decision                    20261211150300 (admin_decide_report)
--   block_removed                      20261211150400 (admin_remove_block)
--   warning_revoked                    20261211150500 (admin_revoke_warning)
--   threshold_changed / trust_review_updated /
--   cancellation_approved              20261211150700 (existing RPCs now log)
--
-- The list below is the live staging list on 2026-12-11 (prod's plus
-- attention_snoozed from 20261210140000 and admin_nudge_sent from
-- 20261211130100) plus the ten new types, so prod must apply those two first
-- (stack order: #1119, #1120, #1121, #1122, then this).
--
-- DOWN: supabase/rollbacks/{staging,production}/20261211150000_*.down.sql.
-- admin_action_log is append-only: the down keeps the wide CHECK if any row
-- already uses a new type.

ALTER TABLE public.admin_action_log DROP CONSTRAINT IF EXISTS admin_action_log_action_type_check;
ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check
  CHECK (action_type = ANY (ARRAY[
    'force_retry_withdrawal'::text,
    'manual_balance_adjustment'::text,
    'mark_externally_settled_withdrawal'::text,
    'reverse_stripe_transfer'::text,
    'run_stripe_balance_sync'::text,
    'acknowledge_reconciliation_finding'::text,
    'account_status_change'::text,
    'role_change'::text,
    'id_verification_review'::text,
    'clear_earnings_hold'::text,
    'correction_note'::text,
    'release_review_approve'::text,
    'release_review_reject'::text,
    'attention_snoozed'::text,
    'admin_nudge_sent'::text,
    -- new in 20261211150000
    'support_case_assigned'::text,
    'support_case_note'::text,
    'support_case_replied'::text,
    'support_case_resolved'::text,
    'report_decision'::text,
    'block_removed'::text,
    'warning_revoked'::text,
    'threshold_changed'::text,
    'trust_review_updated'::text,
    'cancellation_approved'::text
  ]));
