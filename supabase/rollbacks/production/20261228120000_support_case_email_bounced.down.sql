-- Rollback for supabase/migrations/20261228120000_support_case_email_bounced.sql (#1272).
-- Nothing to undo in the database: 'email_bounced' stays in
-- support_cases_kind_check. Removing it would fail once a case of that kind
-- exists, and an unused allowed value is harmless. To stop the cases, take
-- `email.bounced` off the Resend webhook.

SELECT 1;
