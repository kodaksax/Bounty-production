-- Rollback (production) of 20261216150000_server_only_functions.sql.
-- Gives back what migrations had granted on purpose: the two checks and the
-- cancellation paths signed-in people could use, and logs without a budget.
-- The rest of section 1 was never meant to be open, and public.users has no
-- reader, so those stay closed.

BEGIN;

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.is_blocked_pair(uuid,uuid)',
    'public.fn_compute_bounty_quality_score(uuid)',
    'public.assert_profile_balance_not_frozen(uuid)',
    'public.create_bounty_cancellation(uuid,text,text,uuid,text,text,text,numeric,numeric,text,timestamp with time zone)'
  ] LOOP
    IF to_regprocedure(f) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', to_regprocedure(f));
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.write_client_log(
  p_level TEXT,
  p_message TEXT,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_level NOT IN ('info', 'warn', 'error')
    OR p_message IS NULL
    OR length(trim(p_message)) = 0
    OR length(p_message) > 1_000
    OR octet_length(coalesce(p_metadata, '{}'::jsonb)::text) > 16_384 THEN
    RAISE EXCEPTION 'Invalid client log payload' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.client_logs (level, message, metadata, user_id)
  VALUES (p_level, p_message, coalesce(p_metadata, '{}'::jsonb), auth.uid());
END;
$$;

DROP INDEX IF EXISTS public.client_logs_signed_out_idx;
DROP INDEX IF EXISTS public.client_logs_user_idx;

DROP POLICY IF EXISTS bounty_cancellations_insert_hunter_only ON public.bounty_cancellations;
CREATE POLICY bounty_cancellations_insert_hunter_only
  ON public.bounty_cancellations
  FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = requester_id
    AND requester_type = 'hunter'
    AND EXISTS (
      SELECT 1 FROM public.bounties b
       WHERE b.id = bounty_cancellations.bounty_id
         AND b.accepted_by = (SELECT auth.uid())
    )
  );

COMMIT;
