-- =====================================================================
-- How many hunters were really told about my bounty.
--
-- BEFORE
--   The poster's confirmation screen could only say "Hunters can apply now",
--   because the delivery ledger (20261014230000) is service-role only. On
--   2026-12-23 a first poster's bounty reached 21 hunters within seven
--   seconds; they were never told, and deleted it two minutes later.
--
-- WHAT THIS DOES
--   get_my_bounty_hunters_notified(bounty) -> integer
--     Distinct hunters with at least one delivery in state 'accepted': the
--     push or email provider took it, or the in-app notice was written.
--     Queued, suppressed, failed and unknown are not counted.
--     Answers only the bounty's own poster. Anyone else, and a bounty that
--     doesn't exist, get NULL. A number only: never who the hunters are.
--   Read only. Dispatch, targeting and delivery are not touched.
--
-- Clients without this function keep the old line, so it can be applied
-- before or after the app update.
--
-- DOWN: supabase/rollbacks/{staging,production}/20261224120000_my_bounty_hunters_notified.down.sql
-- =====================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.get_my_bounty_hunters_notified(p_bounty_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT (
    SELECT count(DISTINCT d.hunter_id)::integer
      FROM public.bounty_hunter_notifications n
      JOIN public.bounty_targeting_deliveries d
        ON d.outbox_id = n.outbox_id AND d.hunter_id = n.hunter_id
     WHERE n.bounty_id = b.id
       AND d.state = 'accepted'
  )
  FROM public.bounties b
  WHERE b.id = p_bounty_id
    AND auth.uid() IS NOT NULL
    AND COALESCE(b.poster_id, b.user_id) = auth.uid();
$$;

COMMENT ON FUNCTION public.get_my_bounty_hunters_notified(uuid) IS
  'For the bounty''s own poster: distinct hunters with an accepted delivery (provider accepted, or in-app notice written). NULL for anyone else. See 20261224120000.';

REVOKE ALL ON FUNCTION public.get_my_bounty_hunters_notified(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_bounty_hunters_notified(uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
