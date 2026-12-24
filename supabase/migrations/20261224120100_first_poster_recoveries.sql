-- =====================================================================
-- Follow up personally when a first poster takes their bounty down.
--
-- WHY
--   On 2026-12-23 a first poster published, deleted about two minutes later,
--   tried again and left. Nobody was told; it was found by reading events.
--
-- WHAT THIS DOES
--   first_poster_recoveries   one row per poster, ever. Opened when the
--     poster themselves deletes the first bounty they ever posted within 60
--     minutes of posting it. Ids, times, counts and what the bounty was (not
--     its text): the title is read from the bounty when an admin looks.
--   trg_bounties_zz_first_poster_recovery   opens it, and pages the admin
--     recipients once (in-app and push, "warning" severity, so no email).
--     The type is 'update', which waits for quiet hours: this is worth a call
--     in the morning, not at 3am. The page names nobody.
--   trg_bounties_zz_first_poster_repost     fills in the next bounty they post.
--   admin_first_poster_recoveries()         admin only: the list, with whether
--     the poster has been back since.
--   admin_update_first_poster_recovery()    admin only: contacted / dismissed /
--     reopened, with who, when, how and a note.
--
--   Nothing here contacts the poster. A person does that, then records it.
--   Both triggers swallow their own errors as a WARNING, so a delete or a
--   post can never fail because of them.
--
-- NOT COUNTED
--   Internal accounts and test bounties. Deletes by an admin or the server
--   (auth.uid() is not the poster).
--
-- BACKFILL
--   First bounties deleted within 60 minutes in the last 14 days, without a
--   page. Those rows can't prove who deleted them, so context.backfilled is
--   true.
--
-- DOWN: supabase/rollbacks/{staging,production}/20261224120100_first_poster_recoveries.down.sql
-- =====================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.first_poster_recoveries (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- One per person: a first bounty happens once. Goes with the account.
  poster_id          uuid        NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  bounty_id          uuid        NOT NULL,
  posted_at          timestamptz NOT NULL,
  deleted_at         timestamptz NOT NULL,
  context            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  status             text        NOT NULL DEFAULT 'open'
                                 CHECK (status IN ('open', 'contacted', 'dismissed')),
  contact_channel    text        CHECK (contact_channel IN ('email', 'phone', 'in_app', 'other')),
  contacted_at       timestamptz,
  note               text        CHECK (note IS NULL OR length(note) <= 500),
  updated_by         uuid,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  reposted_bounty_id uuid,
  reposted_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'contacted' OR (contacted_at IS NOT NULL AND contact_channel IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS first_poster_recoveries_status_idx
  ON public.first_poster_recoveries (status, deleted_at DESC);

-- Read and written only through the triggers and the admin RPCs below.
ALTER TABLE public.first_poster_recoveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.first_poster_recoveries FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.first_poster_recoveries TO service_role;

COMMENT ON TABLE public.first_poster_recoveries IS
  'First posters who deleted their first bounty within 60 minutes, for a personal follow-up. One row per poster. See 20261224120100.';

-- What an admin needs to know before getting in touch, without the bounty's text.
CREATE OR REPLACE FUNCTION public.fn_first_poster_recovery_context(p_bounty public.bounties)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'category',         p_bounty.category,
    'amount',           p_bounty.amount,
    -- 'at_post' is charged when posting: the app also deletes such a bounty by
    -- itself when that charge fails, and the admin card says so.
    'funding_mode',     p_bounty.funding_mode,
    'is_for_honor',     COALESCE(p_bounty.is_for_honor, false),
    'applications',     (SELECT count(*) FROM public.bounty_requests r WHERE r.bounty_id = p_bounty.id),
    'hunters_notified', (SELECT count(DISTINCT d.hunter_id)
                           FROM public.bounty_hunter_notifications n
                           JOIN public.bounty_targeting_deliveries d
                             ON d.outbox_id = n.outbox_id AND d.hunter_id = n.hunter_id
                          WHERE n.bounty_id = p_bounty.id AND d.state = 'accepted')
  );
$$;
REVOKE ALL ON FUNCTION public.fn_first_poster_recovery_context(public.bounties) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_open_first_poster_recovery()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_poster  uuid := COALESCE(NEW.poster_id, NEW.user_id);
  v_deleted timestamptz := COALESCE(NEW.deleted_at, now());
  v_id      uuid;
  v_minutes integer;
BEGIN
  IF v_poster IS NULL
     OR auth.uid() IS DISTINCT FROM v_poster
     OR COALESCE(NEW.is_test, false)
     OR v_deleted - NEW.created_at > interval '60 minutes'
     OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_poster AND COALESCE(p.is_internal, false))
     OR EXISTS (SELECT 1 FROM public.bounties b
                 WHERE COALESCE(b.poster_id, b.user_id) = v_poster
                   AND b.id <> NEW.id
                   AND b.created_at <= NEW.created_at)
  THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.first_poster_recoveries (poster_id, bounty_id, posted_at, deleted_at, context)
  VALUES (v_poster, NEW.id, NEW.created_at, v_deleted, public.fn_first_poster_recovery_context(NEW))
  ON CONFLICT (poster_id) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_minutes := GREATEST(1, round(extract(epoch FROM v_deleted - NEW.created_at) / 60))::integer;
  -- Its own block: a page that can't be queued must not undo the row above.
  BEGIN
    PERFORM public.fn_notify_admins(
      'update',
      'warning',
      'A first poster took their bounty down',
      format('Deleted %s after posting. Open Today to see what happened and follow up.',
             CASE WHEN v_minutes = 1 THEN '1 minute' ELSE v_minutes || ' minutes' END),
      jsonb_build_object('first_poster_recovery_id', v_id)
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'fn_open_first_poster_recovery: admin page not queued for recovery %: %', v_id, SQLERRM;
  END;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_open_first_poster_recovery failed for bounty %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_open_first_poster_recovery() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_bounties_zz_first_poster_recovery ON public.bounties;
CREATE TRIGGER trg_bounties_zz_first_poster_recovery
  AFTER UPDATE OF status ON public.bounties
  FOR EACH ROW
  WHEN (NEW.status::text = 'deleted' AND OLD.status::text IS DISTINCT FROM 'deleted')
  EXECUTE FUNCTION public.fn_open_first_poster_recovery();

CREATE OR REPLACE FUNCTION public.fn_note_first_poster_repost()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.first_poster_recoveries r
     SET reposted_bounty_id = NEW.id, reposted_at = NEW.created_at, updated_at = now()
   WHERE r.poster_id = COALESCE(NEW.poster_id, NEW.user_id)
     AND r.reposted_at IS NULL
     AND r.bounty_id <> NEW.id;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_note_first_poster_repost failed for bounty %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_note_first_poster_repost() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_bounties_zz_first_poster_repost ON public.bounties;
CREATE TRIGGER trg_bounties_zz_first_poster_repost
  AFTER INSERT ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.fn_note_first_poster_repost();

-- ── Admin: the list ──────────────────────────────────────────────────────
-- Open ones first, then the latest 30 days of the rest so results stay visible.
CREATE OR REPLACE FUNCTION public.admin_first_poster_recoveries()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.admin_assert_role();
  RETURN COALESCE((
    SELECT jsonb_agg(x.j ORDER BY (x.status = 'open') DESC, x.deleted_at DESC)
      FROM (
        SELECT r.status, r.deleted_at, jsonb_build_object(
          'id',                 r.id,
          'poster_id',          r.poster_id,
          'username',           p.username,
          'bounty_id',          r.bounty_id,
          'title',              b.title,
          'posted_at',          r.posted_at,
          'deleted_at',         r.deleted_at,
          'context',            r.context,
          'status',             r.status,
          'contact_channel',    r.contact_channel,
          'contacted_at',       r.contacted_at,
          'note',               r.note,
          'reposted_bounty_id', r.reposted_bounty_id,
          'reposted_at',        r.reposted_at,
          'last_session_at',    p.last_session_at,
          -- The app writes a session at most every 30 minutes, so anything
          -- later than that is a new visit, not the one they deleted it in.
          'returned',           COALESCE(p.last_session_at > r.deleted_at + interval '30 minutes', false),
          'returned_after_contact', COALESCE(p.last_session_at > r.contacted_at, false)
        ) AS j
          FROM public.first_poster_recoveries r
          JOIN public.profiles p ON p.id = r.poster_id
          LEFT JOIN public.bounties b ON b.id = r.bounty_id
         WHERE r.status = 'open' OR r.deleted_at > now() - interval '30 days'
         ORDER BY (r.status = 'open') DESC, r.deleted_at DESC
         LIMIT 50
      ) x
  ), '[]'::jsonb);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_first_poster_recoveries() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_first_poster_recoveries() TO authenticated, service_role;

-- ── Admin: what was done about it ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_update_first_poster_recovery(
  p_id      uuid,
  p_status  text,
  p_channel text DEFAULT NULL,
  p_note    text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
BEGIN
  PERFORM public.admin_assert_role();

  IF p_status IS NULL OR p_status NOT IN ('open', 'contacted', 'dismissed') THEN
    RAISE EXCEPTION 'p_status must be open, contacted or dismissed' USING ERRCODE = '22023';
  END IF;
  IF p_status = 'contacted' AND (p_channel IS NULL OR p_channel NOT IN ('email', 'phone', 'in_app', 'other')) THEN
    RAISE EXCEPTION 'p_channel must be email, phone, in_app or other' USING ERRCODE = '22023';
  END IF;
  IF length(v_note) > 500 THEN
    RAISE EXCEPTION 'The note is longer than 500 characters' USING ERRCODE = '22023';
  END IF;

  UPDATE public.first_poster_recoveries r
     SET status          = p_status,
         contact_channel = CASE p_status WHEN 'contacted' THEN p_channel WHEN 'open' THEN NULL ELSE r.contact_channel END,
         contacted_at    = CASE p_status WHEN 'contacted' THEN COALESCE(r.contacted_at, now())
                                         WHEN 'open' THEN NULL ELSE r.contacted_at END,
         note            = COALESCE(v_note, r.note),
         updated_by      = auth.uid(),
         updated_at      = now()
   WHERE r.id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No such recovery' USING ERRCODE = 'P0002';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_update_first_poster_recovery(uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_update_first_poster_recovery(uuid, text, text, text) TO authenticated, service_role;

-- ── Backfill, without paging anyone ──────────────────────────────────────
INSERT INTO public.first_poster_recoveries
  (poster_id, bounty_id, posted_at, deleted_at, context, reposted_bounty_id, reposted_at)
SELECT p.id, b.id, b.created_at, b.deleted_at,
       public.fn_first_poster_recovery_context(b) || jsonb_build_object('backfilled', true),
       nxt.id, nxt.created_at
  FROM public.bounties b
  JOIN public.profiles p ON p.id = COALESCE(b.poster_id, b.user_id)
  LEFT JOIN LATERAL (
    SELECT n.id, n.created_at FROM public.bounties n
     WHERE COALESCE(n.poster_id, n.user_id) = p.id AND n.id <> b.id AND n.created_at > b.created_at
     ORDER BY n.created_at LIMIT 1
  ) nxt ON true
 WHERE b.status::text = 'deleted'
   AND b.deleted_at > now() - interval '14 days'
   AND b.deleted_at - b.created_at <= interval '60 minutes'
   AND NOT COALESCE(b.is_test, false)
   AND NOT COALESCE(p.is_internal, false)
   AND NOT EXISTS (SELECT 1 FROM public.bounties e
                    WHERE COALESCE(e.poster_id, e.user_id) = p.id AND e.id <> b.id AND e.created_at <= b.created_at)
ON CONFLICT (poster_id) DO NOTHING;

NOTIFY pgrst, 'reload schema';

COMMIT;
