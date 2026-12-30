-- "Tell <name>" skips a job held for review (#1317).
--
-- Why: invite_past_helper (20261223210000) checks that the job is open, but
-- not whether moderation is holding it. A held listing (flagged, under_review,
-- hidden or removed in bounty_moderation) is hidden from everyone but the
-- poster, admins and existing applicants, so the past helper would get a
-- notice whose tap opens a job they can't see, before a person has reviewed it.
--
-- What changes: invite_past_helper raises 'job_held_for_review' (22023) for a
-- held job, before anything is queued. Everything else is the live body,
-- unchanged. The app already treats any refusal as "not sent" and never
-- blocks the post (lib/services/rehire-invite-service.ts); it now records this
-- reason by name in rehire_invite_skipped.
--
-- Apply order: no function deploy depends on it. Apply any time; an app
-- update is only needed for the analytics reason name.
--
-- Rollback: supabase/rollbacks/production/20261229120000_rehire_invite_skips_held_jobs.down.sql
-- restores the 20261223210000 body.

BEGIN;

CREATE OR REPLACE FUNCTION public.invite_past_helper(p_bounty_id uuid, p_helper_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid    uuid := auth.uid();
  v_title  text;
  v_status text;
  v_poster uuid;
  v_name   text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_signed_in' USING ERRCODE = '42501';
  END IF;

  SELECT b.title, b.status::text, COALESCE(b.poster_id, b.user_id)
    INTO v_title, v_status, v_poster
    FROM public.bounties b
   WHERE b.id = p_bounty_id;
  IF NOT FOUND OR v_poster IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'not_your_job' USING ERRCODE = '42501';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'job_not_open' USING ERRCODE = '22023';
  END IF;
  -- 20261229120000: a listing held for moderation is hidden from the helper
  -- (bounties_select_moderation_hold), so a nudge would open a job they can't
  -- see, and would reach them before a person has looked at it.
  IF EXISTS (SELECT 1 FROM public.bounty_moderation m
              WHERE m.bounty_id = p_bounty_id
                AND public.fn_moderation_state_is_held(m.state))
  THEN
    RAISE EXCEPTION 'job_held_for_review' USING ERRCODE = '22023';
  END IF;

  IF p_helper_id IS NULL OR p_helper_id = v_uid OR NOT EXISTS (
       SELECT 1 FROM public.bounties pb
        WHERE COALESCE(pb.poster_id, pb.user_id) = v_uid
          AND pb.accepted_by = p_helper_id
          AND pb.status = 'completed')
  THEN
    RAISE EXCEPTION 'not_a_past_helper' USING ERRCODE = '42501';
  END IF;

  IF public.is_blocked_pair(v_uid, p_helper_id)
     OR EXISTS (SELECT 1 FROM public.profiles p
                 WHERE p.id = p_helper_id AND COALESCE(p.account_status, 'active') IN ('suspended', 'banned'))
  THEN
    RAISE EXCEPTION 'helper_unavailable' USING ERRCODE = '42501';
  END IF;

  -- One notice per job per helper, even when two taps arrive together.
  PERFORM pg_advisory_xact_lock(hashtext('rehire_invite:' || p_bounty_id::text || ':' || p_helper_id::text));
  IF EXISTS (SELECT 1 FROM public.notifications_outbox o
              WHERE o.bounty_id = p_bounty_id::text
                AND o.data ->> 'type' = 'rehire_invite'
                AND o.recipients @> jsonb_build_array(p_helper_id))
  THEN
    RETURN 'already_sent';
  END IF;

  SELECT NULLIF(btrim(p.username), '') INTO v_name FROM public.profiles p WHERE p.id = v_uid;

  INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id)
  VALUES (
    jsonb_build_array(p_helper_id),
    COALESCE(v_name, 'Someone you helped before') || ' posted a job like last time',
    COALESCE(NULLIF(btrim(v_title), ''), 'A new job') || '. Take a look and offer if you can help.',
    jsonb_build_object('type', 'rehire_invite', 'bounty_id', p_bounty_id, 'poster_id', v_uid),
    p_bounty_id::text
  );
  RETURN 'sent';
END;
$function$;

REVOKE ALL ON FUNCTION public.invite_past_helper(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.invite_past_helper(uuid, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.invite_past_helper(uuid, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
