-- Migration: tell open boards when a listing is held or released (#1151)
-- Date: 2026-12-23
-- Rollback: supabase/rollbacks/production/20261223150000_bounty_visibility_broadcast.down.sql
--
-- WHY
--   bounties_select_moderation_hold (RESTRICTIVE) hides a listing from new
--   reads when its moderation state is flagged / under_review / hidden /
--   removed, or when its poster is suspended or banned (20261220230100). A
--   board that already loaded the listing keeps showing it until a full
--   reload: neither change touches the bounties row, and Realtime
--   postgres_changes drops any event a subscriber is not allowed to read, so
--   nothing could ever reach those boards.
--
-- WHAT
--   fn_broadcast_bounty_visibility(ids) sends {"ids": [...]} as event
--   `visibility_changed` on the public broadcast topic `bounty-visibility`.
--   The app (lib/realtime/bounty-visibility.ts) reads each id back through
--   RLS: a row it may no longer read leaves the board, and a released one
--   comes back where it belongs. The payload holds only ids already visible
--   on the public feed, not the reason or the direction of the change.
--
--   Two triggers call it, only for listings that are open, and only when the
--   held/not-held answer actually changes:
--     * bounty_moderation, AFTER INSERT OR UPDATE OF state
--     * profiles, AFTER UPDATE OF account_status (into or out of
--       suspended/banned): that poster's open listings, at most 100.
--
--   A failed send is logged as a WARNING and never blocks the moderation or
--   suspension write. Volume: 26 held/released transitions in the 30 days to
--   2026-12-23 in prod, so about one broadcast a day.
--
-- No data changes.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_moderation_state_is_held(p_state text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public', 'pg_temp'
AS $$
  -- Keep in step with fn_bounty_moderation_visible.
  SELECT COALESCE(p_state IN ('flagged', 'under_review', 'hidden', 'removed'), false);
$$;
REVOKE ALL ON FUNCTION public.fn_moderation_state_is_held(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_moderation_state_is_held(text) FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_broadcast_bounty_visibility(p_bounty_ids uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF p_bounty_ids IS NULL OR cardinality(p_bounty_ids) = 0 THEN
    RETURN;
  END IF;
  BEGIN
    PERFORM realtime.send(
      jsonb_build_object('ids', to_jsonb(p_bounty_ids)),
      'visibility_changed',
      'bounty-visibility',
      false
    );
  EXCEPTION WHEN OTHERS THEN
    -- Boards then catch up on their next load, as before this migration.
    RAISE WARNING 'fn_broadcast_bounty_visibility: % (%)', SQLERRM, SQLSTATE;
  END;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_broadcast_bounty_visibility(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_broadcast_bounty_visibility(uuid[]) FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_bounty_moderation_broadcast_visibility()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_was boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_was := public.fn_moderation_state_is_held(OLD.state);
  END IF;
  IF v_was IS NOT DISTINCT FROM public.fn_moderation_state_is_held(NEW.state) THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.bounties b WHERE b.id = NEW.bounty_id AND b.status = 'open') THEN
    PERFORM public.fn_broadcast_bounty_visibility(ARRAY[NEW.bounty_id]);
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.trg_bounty_moderation_broadcast_visibility() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_bounty_moderation_broadcast_visibility() FROM anon, authenticated;

DROP TRIGGER IF EXISTS zz_bounty_moderation_broadcast_visibility ON public.bounty_moderation;
CREATE TRIGGER zz_bounty_moderation_broadcast_visibility
  AFTER INSERT OR UPDATE OF state ON public.bounty_moderation
  FOR EACH ROW EXECUTE FUNCTION public.trg_bounty_moderation_broadcast_visibility();

CREATE OR REPLACE FUNCTION public.trg_profiles_broadcast_listing_visibility()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_ids uuid[];
BEGIN
  -- Keep in step with fn_bounty_moderation_visible.
  IF COALESCE(OLD.account_status IN ('suspended', 'banned'), false)
     IS NOT DISTINCT FROM COALESCE(NEW.account_status IN ('suspended', 'banned'), false) THEN
    RETURN NULL;
  END IF;
  SELECT array_agg(x.id) INTO v_ids
    FROM (SELECT b.id FROM public.bounties b
           WHERE COALESCE(b.poster_id, b.user_id) = NEW.id
             AND b.status = 'open'
           ORDER BY b.created_at DESC
           LIMIT 100) x;
  PERFORM public.fn_broadcast_bounty_visibility(v_ids);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.trg_profiles_broadcast_listing_visibility() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_profiles_broadcast_listing_visibility() FROM anon, authenticated;

DROP TRIGGER IF EXISTS zz_profiles_broadcast_listing_visibility ON public.profiles;
CREATE TRIGGER zz_profiles_broadcast_listing_visibility
  AFTER UPDATE OF account_status ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.trg_profiles_broadcast_listing_visibility();

COMMIT;
