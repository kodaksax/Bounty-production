-- #1272, #1236: a support case for an account whose email address bounces.
--
-- Some people sign up with an address that doesn't exist. Every receipt, offer
-- and sign-in link to them is lost and nobody at Bounty hears about it.
-- email-inbound now opens a case when Resend reports a permanent bounce; this
-- adds its kind, 'email_bounced', to support_cases_kind_check.
--
-- Either can go first: until this is applied the case insert is refused and
-- the webhook asks Resend to retry. Nothing is sent until the Resend webhook is
-- subscribed to `email.bounced`.
--
-- Rollback: supabase/rollbacks/production/20261228120000_support_case_email_bounced.down.sql
-- Checked by scripts/verify-support-case-email-bounced-pglite.mjs.

BEGIN;

-- The full list: 20261203120000_wallet_two_balances.sql's plus
-- 'email_bounced'. Fail closed: if the database being migrated allows a kind
-- this list lacks, stop and name it instead of dropping it.
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(m[1], ', ') INTO v_missing
    FROM pg_constraint c,
         regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''::text', 'g') AS m
   WHERE c.conrelid = 'public.support_cases'::regclass AND c.conname = 'support_cases_kind_check'
     AND NOT (m[1] = ANY (ARRAY['email_reply', 'email_reply_unmatched', 'web_contact', 'problem_report', 'completion_without_submission', 'release_blocked', 'geocode_failed', 'wallet_card_refund', 'email_bounced']));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'support case email_bounced: support_cases_kind_check here allows kinds this rebuild would drop: %', v_missing;
  END IF;
END $$;

ALTER TABLE public.support_cases DROP CONSTRAINT IF EXISTS support_cases_kind_check;
ALTER TABLE public.support_cases ADD CONSTRAINT support_cases_kind_check
  CHECK (kind = ANY (ARRAY['email_reply', 'email_reply_unmatched', 'web_contact', 'problem_report', 'completion_without_submission', 'release_blocked', 'geocode_failed', 'wallet_card_refund', 'email_bounced']));

COMMIT;
