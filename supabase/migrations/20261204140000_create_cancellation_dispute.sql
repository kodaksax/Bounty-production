-- Open a cancellation dispute and place its hold in one transaction
-- (2026-12-04 error-handling initiative).
--
-- dispute-service.createDispute inserted the bounty_disputes row, then called
-- fn_open_dispute_hold in a second request, and when the hold call failed it
-- tried to DELETE the row it had just created. Since
-- 20261001120000_dispute_authorization_lockdown.sql participants have no
-- DELETE grant or policy on bounty_disputes, and fn_bounty_disputes_guard
-- rejects a client DELETE as well, so that delete never ran: the open dispute
-- stayed behind without its hold, the user was told the report had failed,
-- and trying again opened a second dispute.
--
-- create_cancellation_dispute does the insert and the hold in one statement.
-- If the hold raises, the insert is rolled back with it, so there is nothing
-- to clean up from the client.
--
-- SECURITY INVOKER on purpose: the insert runs as the caller, so the checks
-- that guard a client insert today apply unchanged --
-- bounty_disputes_insert_participant (RLS) and fn_bounty_disputes_guard
-- (trigger) -- and the cancellation lookup is limited by
-- bounty_cancellations_select_related. Nothing is re-implemented here.
-- fn_open_dispute_hold(integer) is SECURITY DEFINER and already granted to
-- authenticated, exactly as when the client called it directly. The explicit
-- ::integer picks that overload whatever the id column's integer width, and
-- avoids the uuid overload of the same name.
--
-- The client keeps the two-request path as a fallback while this function is
-- missing (PostgREST PGRST202), and no longer pretends its delete worked.
--
-- Verified on PGlite: scripts/verify-create-cancellation-dispute-pglite.mjs.
-- Not applied anywhere yet. Apply to staging first, then production with a
-- go. Rollback at the bottom.

BEGIN;

CREATE OR REPLACE FUNCTION public.create_cancellation_dispute(
  p_cancellation_id UUID,
  p_initiator_id    UUID,
  p_reason          TEXT
)
RETURNS SETOF public.bounty_disputes
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_bounty_id UUID;
  v_dispute   public.bounty_disputes%rowtype;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '42501';
  END IF;

  -- Read through the caller's RLS: a request they can't see is "not found".
  SELECT bc.bounty_id INTO v_bounty_id
    FROM public.bounty_cancellations bc
   WHERE bc.id = p_cancellation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cancellation % not found', p_cancellation_id USING ERRCODE = 'P0002';
  END IF;

  -- Same columns the client inserted before. RLS and the guard trigger decide
  -- whether the caller may open it (participant, accepted bounty, initiator =
  -- caller, undecided).
  INSERT INTO public.bounty_disputes (
    cancellation_id, bounty_id, initiator_id, reason, evidence_json, status
  ) VALUES (
    p_cancellation_id, v_bounty_id, p_initiator_id, p_reason, NULL, 'open'
  )
  RETURNING * INTO v_dispute;

  PERFORM public.fn_open_dispute_hold(v_dispute.id::integer);

  RETURN NEXT v_dispute;
  RETURN;
END;
$$;

-- New functions are granted to anon directly in this project, so REVOKE FROM
-- PUBLIC alone would leave it callable without signing in.
REVOKE ALL ON FUNCTION public.create_cancellation_dispute(UUID, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_cancellation_dispute(UUID, UUID, TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION public.create_cancellation_dispute(UUID, UUID, TEXT)
  TO authenticated, service_role;

COMMENT ON FUNCTION public.create_cancellation_dispute(UUID, UUID, TEXT) IS
  'Opens a dispute on a cancellation request and places its hold atomically. '
  'SECURITY INVOKER: participant RLS and fn_bounty_disputes_guard apply as for a direct insert.';

COMMIT;

-- Rollback:
--   DROP FUNCTION IF EXISTS public.create_cancellation_dispute(UUID, UUID, TEXT);
-- The app falls back to the two-request path when the function is missing.
