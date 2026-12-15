-- admin_people(...): the People list with the filters an operator needs to
-- answer "who needs help?" (UX-14).
--
-- The list came from admin-profiles 'list': newest first, filter by status
-- only, is_internal not mapped, rows showing "Joined" (last_seen_at is null
-- for everyone). This adds, server-side:
--
--   p_role        all | posters (posted >= 1 job) | helpers (made >= 1 offer
--                 or was hired)
--   p_active_days only people whose last_session_at is within N days
--   p_id_state    all | verified | pending | needs_input | rejected | none
--                 (the inputs of deriveVerificationStatus: Stripe Identity
--                 first, the legacy review as fallback)
--   p_status      all | active | suspended | banned
--   p_class       external (default) | internal | deleted | all. Deleted
--                 accounts are their own class, never folded into external.
--   p_sort        last_active (default; never-seen last) | created
--   p_search      username, display name or email
--
-- Each row carries the counts the list shows (jobs posted, offers, hires,
-- completed as helper) so posters and helpers can be told apart at a glance.
--
-- Read-only. SECURITY DEFINER, admin_assert_role() first, pinned search_path,
-- no anon EXECUTE.
--
-- DOWN: DROP FUNCTION IF EXISTS public.admin_people(text, text, text, integer, text, text, text, integer, integer);
--   (supabase/rollbacks/{staging,production}/20261211140100_admin_people.down.sql)

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_people(
  p_search      text    DEFAULT NULL,
  p_status      text    DEFAULT 'all',
  p_role        text    DEFAULT 'all',
  p_active_days integer DEFAULT NULL,
  p_id_state    text    DEFAULT 'all',
  p_class       text    DEFAULT 'external',
  p_sort        text    DEFAULT 'last_active',
  p_limit       integer DEFAULT 25,
  p_offset      integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_search text := NULLIF(btrim(regexp_replace(COALESCE(p_search, ''), '[%_\\]', ' ', 'g')), '');
  v_limit  integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 200);
  v_offset integer := GREATEST(COALESCE(p_offset, 0), 0);
  v_out    jsonb;
BEGIN
  PERFORM public.admin_assert_role();

  IF COALESCE(p_status, 'all') NOT IN ('all', 'active', 'suspended', 'banned') THEN
    RAISE EXCEPTION 'unknown status filter %', p_status USING ERRCODE = '22023';
  END IF;
  IF COALESCE(p_role, 'all') NOT IN ('all', 'posters', 'helpers') THEN
    RAISE EXCEPTION 'unknown role filter %', p_role USING ERRCODE = '22023';
  END IF;
  IF COALESCE(p_id_state, 'all') NOT IN ('all', 'verified', 'pending', 'needs_input', 'rejected', 'none') THEN
    RAISE EXCEPTION 'unknown ID filter %', p_id_state USING ERRCODE = '22023';
  END IF;
  IF COALESCE(p_class, 'external') NOT IN ('external', 'internal', 'deleted', 'all') THEN
    RAISE EXCEPTION 'unknown account filter %', p_class USING ERRCODE = '22023';
  END IF;
  IF COALESCE(p_sort, 'last_active') NOT IN ('last_active', 'created') THEN
    RAISE EXCEPTION 'unknown sort %', p_sort USING ERRCODE = '22023';
  END IF;

  WITH base AS (
    SELECT p.*,
           CASE WHEN p.deleted_at IS NOT NULL THEN 'deleted'
                WHEN COALESCE(p.is_internal, false) THEN 'internal'
                ELSE 'external' END AS klass,
           CASE WHEN p.stripe_identity_status = 'verified' OR p.id_verification_status = 'verified' THEN 'verified'
                WHEN p.stripe_identity_status = 'processing' OR p.id_verification_status = 'pending' THEN 'pending'
                WHEN p.stripe_identity_status = 'requires_input' THEN 'needs_input'
                WHEN p.id_verification_status = 'rejected' THEN 'rejected'
                ELSE 'none' END AS id_state,
           (SELECT count(*) FROM public.bounties b
             WHERE b.poster_id = p.id OR (b.poster_id IS NULL AND b.user_id = p.id)) AS posted,
           (SELECT count(*) FROM public.bounty_requests r WHERE r.hunter_id = p.id) AS offers,
           (SELECT count(*) FROM public.bounties b WHERE b.accepted_by = p.id) AS hires,
           (SELECT count(*) FROM public.bounties b WHERE b.accepted_by = p.id AND b.status::text = 'completed') AS completed_as_helper
      FROM public.profiles p
  ), filtered AS (
    SELECT * FROM base
     WHERE (COALESCE(p_status, 'all') = 'all' OR COALESCE(account_status, 'active') = p_status)
       AND (COALESCE(p_class, 'external') = 'all' OR klass = COALESCE(p_class, 'external'))
       AND (COALESCE(p_id_state, 'all') = 'all' OR id_state = p_id_state)
       AND (COALESCE(p_role, 'all') = 'all'
            OR (p_role = 'posters' AND posted > 0)
            OR (p_role = 'helpers' AND (offers > 0 OR hires > 0)))
       AND (p_active_days IS NULL
            OR (last_session_at IS NOT NULL AND last_session_at >= now() - make_interval(days => p_active_days)))
       AND (v_search IS NULL
            OR username ILIKE '%' || v_search || '%'
            OR display_name ILIKE '%' || v_search || '%'
            OR email ILIKE '%' || v_search || '%'
            OR id::text = lower(v_search))
  ), page AS (
    SELECT * FROM filtered
     ORDER BY
       CASE WHEN COALESCE(p_sort, 'last_active') = 'last_active' THEN last_session_at END DESC NULLS LAST,
       created_at DESC, id
     LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'limit', v_limit,
    'offset', v_offset,
    'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', pg.id,
        'username', COALESCE(pg.username, pg.display_name, pg.full_name),
        'display_name', COALESCE(pg.display_name, pg.full_name),
        'email', pg.email,
        'avatar', pg.avatar,
        'account_status', COALESCE(pg.account_status, 'active'),
        'is_internal', COALESCE(pg.is_internal, false),
        'class', pg.klass,
        'deleted_at', pg.deleted_at,
        'created_at', pg.created_at,
        'last_session_at', pg.last_session_at,
        'id_state', pg.id_state,
        'stripe_identity_status', pg.stripe_identity_status,
        'id_verification_status', pg.id_verification_status,
        'phone_verified', COALESCE(pg.phone_verified, false),
        'balance', COALESCE(pg.balance, 0),
        'balance_frozen', COALESCE(pg.balance_frozen, false),
        'posted', pg.posted,
        'offers', pg.offers,
        'hires', pg.hires,
        'completed_as_helper', pg.completed_as_helper)
        ORDER BY pg.last_session_at DESC NULLS LAST, pg.created_at DESC, pg.id)
        FROM page pg), '[]'::jsonb))
    INTO v_out;

  -- The page CTE already holds the right order for 'created'; rebuild items
  -- in that order when asked, since the aggregate above orders by activity.
  IF COALESCE(p_sort, 'last_active') = 'created' THEN
    v_out := jsonb_set(v_out, '{items}', COALESCE((
      SELECT jsonb_agg(i ORDER BY (i ->> 'created_at')::timestamptz DESC, i ->> 'id')
        FROM jsonb_array_elements(v_out -> 'items') i), '[]'::jsonb));
  END IF;

  RETURN v_out;
END;
$$;

COMMENT ON FUNCTION public.admin_people(text, text, text, integer, text, text, text, integer, integer) IS
  'Admin People list (UX-14): filters for posters/helpers, last_session_at activity, ID state, status and account class (external default, deleted never folded in); sort by last active or created. Read-only, admin-gated. See 20261211140100.';

REVOKE ALL ON FUNCTION public.admin_people(text, text, text, integer, text, text, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_people(text, text, text, integer, text, text, text, integer, integer) TO authenticated, service_role;

COMMIT;
