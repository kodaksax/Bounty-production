-- Rollback for 20261209120000_reopen_bounty_after_hunter_cancellation.sql
-- Drops the RPC and restores the view and CHECK exactly as 20260925220000
-- defined them. Bounties already reopened stay open; only the rejection_source
-- of their departed hunter's application blocks the CHECK, so relabel those
-- rows first:
--   UPDATE public.bounty_requests SET rejection_source = 'system_bounty_closed'
--    WHERE rejection_source = 'system_hunter_cancelled';

BEGIN;

DROP FUNCTION IF EXISTS public.reopen_bounty_after_hunter_cancellation(UUID, TEXT);

CREATE OR REPLACE VIEW public.bounty_request_outcomes
WITH (security_invoker = true)
AS
SELECT
  br.id          AS request_id,
  br.bounty_id,
  br.poster_id,
  br.hunter_id,
  br.created_at,
  CASE
    WHEN br.status::text = 'accepted'                                THEN 'accepted'
    WHEN br.status::text = 'pending'                                 THEN 'pending'
    WHEN br.rejection_source = 'poster'                              THEN 'poster_declined'
    WHEN br.rejection_source = 'system_expiry'                       THEN 'expired_no_response'
    WHEN br.rejection_source = 'system_poster_absent'                THEN 'closed_poster_absent'
    WHEN br.rejection_source = 'system_bounty_closed'                THEN 'closed_bounty_gone'
    -- Pre-watermark rejections carry no source. The only decision path that
    -- existed then was accepting a sibling, so a filled bounty is attributable.
    WHEN b.accepted_request_id IS NOT NULL AND b.accepted_request_id <> br.id THEN 'not_selected'
    ELSE 'legacy_unknown'
  END AS outcome,
  CASE
    WHEN br.status::text = 'accepted' OR br.rejection_source = 'poster' THEN 'poster'
    WHEN br.rejection_source LIKE 'system\_%'                           THEN 'system'
    WHEN br.status::text = 'rejected'
         AND b.accepted_request_id IS NOT NULL AND b.accepted_request_id <> br.id THEN 'poster'
    ELSE NULL
  END AS outcome_by,
  CASE
    WHEN br.status::text = 'accepted' THEN br.accepted_at AT TIME ZONE 'UTC'
    WHEN br.status::text = 'rejected' THEN br.rejected_at AT TIME ZONE 'UTC'
  END AS outcome_at,
  (COALESCE(pp.is_internal, false) OR COALESCE(hp.is_internal, false) OR COALESCE(b.is_test, false)) AS involves_internal,
  (NOT COALESCE(pp.is_internal, false)
   AND NOT COALESCE(hp.is_internal, false)
   AND NOT COALESCE(b.is_test, false)
   AND COALESCE(pp.account_status, 'active') = 'active'
   AND NOT EXISTS (SELECT 1 FROM public.bounty_moderation bm
                   WHERE bm.bounty_id = br.bounty_id AND bm.state = 'removed')) AS is_legitimate_external
FROM public.bounty_requests br
JOIN public.bounties b ON b.id = br.bounty_id
LEFT JOIN public.profiles pp ON pp.id = br.poster_id
LEFT JOIN public.profiles hp ON hp.id = br.hunter_id;

ALTER TABLE public.bounty_requests
  DROP CONSTRAINT IF EXISTS bounty_requests_rejection_source_check;
ALTER TABLE public.bounty_requests
  ADD CONSTRAINT bounty_requests_rejection_source_check
  CHECK (rejection_source IS NULL OR rejection_source IN (
    'poster', 'system_expiry', 'system_bounty_closed', 'system_poster_absent'
  ));

COMMIT;

NOTIFY pgrst, 'reload schema';
