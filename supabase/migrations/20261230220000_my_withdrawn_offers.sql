-- Migration: a helper can see the offers they took back
-- Date: 2026-12-30
-- Rollback: supabase/rollbacks/production/20261230220000_my_withdrawn_offers.down.sql
-- Checked by scripts/verify-my-withdrawn-offers-pglite.mjs
--
-- WHY (#1171)
--   Taking an offer back deletes its bounty_requests row, so it disappeared
--   from "Your offers" with no trace. The database has recorded each one since
--   20261227140000 ('application.withdrawn' in bounty_events), but only admins
--   can read that table.
--
-- WHAT
--   get_my_withdrawn_offers(): the caller's own withdrawals from the last 30
--   days, newest first, one per job: job id, title and when. Nothing about
--   anyone else, and bounty_events itself stays admin-only. Left out: jobs the
--   caller has offered on again, deleted jobs, and jobs held by moderation.
--
-- ORDER
--   After 20261227140000 (it reads that event). Before or after the app: the
--   app shows no withdrawn offers until this exists.
--
-- Read-only. No existing rows change.

BEGIN;

CREATE OR REPLACE FUNCTION public.get_my_withdrawn_offers()
RETURNS TABLE (bounty_id uuid, title text, withdrawn_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT b.id, b.title, max(e.occurred_at) AS withdrawn_at
    FROM public.bounty_events e
    JOIN public.bounties b ON b.id = e.bounty_id
   WHERE e.actor_id = auth.uid()
     AND e.event_type = 'application.withdrawn'
     AND e.occurred_at > now() - interval '30 days'
     AND b.status::text <> 'deleted'
     AND NOT EXISTS (SELECT 1 FROM public.bounty_requests r
                      WHERE r.bounty_id = b.id AND r.hunter_id = auth.uid())
     AND NOT EXISTS (SELECT 1 FROM public.bounty_moderation m
                      WHERE m.bounty_id = b.id
                        AND public.fn_moderation_state_is_held(m.state))
   GROUP BY b.id, b.title
   ORDER BY withdrawn_at DESC
   LIMIT 50;
$$;

COMMENT ON FUNCTION public.get_my_withdrawn_offers() IS
  'The caller''s own withdrawn offers from the last 30 days, for "Your offers" (#1171).';

REVOKE ALL ON FUNCTION public.get_my_withdrawn_offers() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_withdrawn_offers() TO authenticated;

COMMIT;
