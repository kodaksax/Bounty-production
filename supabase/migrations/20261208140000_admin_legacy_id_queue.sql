-- UX-01, Admin Operations Audit 2026-12-01.
--
-- The manual ID-review path (photos uploaded to the id-verifications bucket,
-- profiles.id_verification_status = 'pending', reviewed at /admin/verifications)
-- was replaced by Stripe Identity. Nothing in the console linked to the queue,
-- so people who submitted under the old path waited 118-175 days, 11 of 12
-- with no selfie (Approve is disabled for them).
--
-- Two admin RPCs, both SECURITY DEFINER, admin_assert_role() first, search_path
-- pinned, no anon EXECUTE (same shape as the other admin_* RPCs):
--
--   admin_legacy_id_queue_summary()
--     What the dashboard row shows. External by default: internal/test
--     accounts are counted separately, never folded in.
--
--   admin_reject_legacy_id_submission(p_user_id, p_notes)
--     Rejects one legacy submission: id_verification_status -> 'rejected',
--     id_reviewed_at / id_reviewer_id set, a rejection reason the app already
--     renders ("Resubmit ID verification"), an admin_action_log row, and a
--     'verification_rejected' notice to the user (send_system_notification)
--     that points to the in-app ID check. All in one transaction: the status
--     change and the notice both happen or neither does. Idempotent: a
--     second call on an already-rejected row is a no-op (no second notice).
--     Refuses (55000) anything that is not a pending legacy row, so it can
--     never touch a Stripe Identity session ('processing') or a verified user.
--
-- Writes to the guarded id_* columns go through the same
-- app.bypass_profile_guard switch apply_identity_webhook_event uses.
--
-- Verified against the live staging catalog on 2026-12-08: profiles has
-- id_reviewed_at / id_reviewer_id / id_submitted_at / selfie_submitted_at /
-- id_verification_rejection_reason; admin_assert_role() and
-- send_system_notification exist; staging has 0 legacy-pending rows (110
-- profiles, all 'unverified'), so staging tests create one inside a
-- rolled-back block.
--
-- This migration does NOT touch any row. It bulk-rejects nothing; the prod
-- queue is cleared by an operator, one person at a time or by their own script.
--
-- DOWN:
--   DROP FUNCTION IF EXISTS public.admin_reject_legacy_id_submission(uuid, text);
--   DROP FUNCTION IF EXISTS public.admin_legacy_id_queue_summary();

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_legacy_id_queue_summary()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM public.admin_assert_role();

  SELECT jsonb_build_object(
    'pending_external',
      count(*) FILTER (WHERE NOT COALESCE(p.is_internal, false)),
    'pending_internal',
      count(*) FILTER (WHERE COALESCE(p.is_internal, false)),
    'missing_selfie_external',
      count(*) FILTER (WHERE NOT COALESCE(p.is_internal, false) AND p.selfie_submitted_at IS NULL),
    'oldest_submitted_at_external',
      min(p.id_submitted_at) FILTER (WHERE NOT COALESCE(p.is_internal, false))
  )
  INTO v_result
  FROM public.profiles p
  WHERE p.id_verification_status = 'pending'
    AND COALESCE(p.stripe_identity_status, '') NOT IN ('processing', 'verified');

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_reject_legacy_id_submission(
  p_user_id uuid,
  p_notes   text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin   uuid := auth.uid();
  v_status  text;
  v_stripe  text;
  v_reviewed timestamptz;
  v_now     timestamptz := now();
  c_reason  CONSTANT text :=
    'We no longer review ID photos by hand. Verify again in the app.';
BEGIN
  PERFORM public.admin_assert_role();

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required' USING ERRCODE = '22023';
  END IF;
  IF p_user_id = v_admin THEN
    RAISE EXCEPTION 'You cannot review your own verification' USING ERRCODE = '42501';
  END IF;

  SELECT p.id_verification_status, p.stripe_identity_status, p.id_reviewed_at
    INTO v_status, v_stripe, v_reviewed
    FROM public.profiles p
   WHERE p.id = p_user_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Profile not found' USING ERRCODE = 'P0002';
  END IF;

  -- Idempotent: already rejected and reviewed -> nothing to do, no second notice.
  IF v_status = 'rejected' AND v_reviewed IS NOT NULL THEN
    RETURN jsonb_build_object('idempotent', true, 'status', 'rejected', 'user_id', p_user_id);
  END IF;

  IF v_status IS DISTINCT FROM 'pending' OR COALESCE(v_stripe, '') IN ('processing', 'verified') THEN
    RAISE EXCEPTION 'Not a pending legacy ID submission (status %, identity %)',
      COALESCE(v_status, 'null'), COALESCE(v_stripe, 'null')
      USING ERRCODE = '55000';
  END IF;

  PERFORM set_config('app.bypass_profile_guard', 'on', true);
  UPDATE public.profiles
     SET id_verification_status           = 'rejected',
         id_reviewed_at                   = v_now,
         id_reviewer_id                   = v_admin,
         id_verification_rejection_reason = c_reason
   WHERE id = p_user_id;
  PERFORM set_config('app.bypass_profile_guard', 'off', true);

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, reason, result, metadata)
  VALUES
    (v_admin, 'id_verification_review', p_user_id,
     COALESCE(NULLIF(btrim(p_notes), ''), 'Legacy manual ID submission rejected: manual review has ended'),
     'success',
     jsonb_build_object('decision', 'rejected', 'legacy', true,
                        'old_status', v_status, 'new_status', 'rejected'));

  -- Same transaction: if the notice cannot be written, the rejection rolls back.
  PERFORM public.send_system_notification(
    p_user_id,
    'verification_rejected',
    'Please verify your ID in the app',
    'We have stopped reviewing ID photos by hand. To get your ID Verified badge, open your Profile and tap "Resubmit ID verification". It only takes a few minutes.',
    jsonb_build_object('legacy', true, 'reason', c_reason)
  );

  RETURN jsonb_build_object('idempotent', false, 'status', 'rejected', 'user_id', p_user_id);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_legacy_id_queue_summary() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_legacy_id_queue_summary() TO authenticated;
REVOKE ALL ON FUNCTION public.admin_reject_legacy_id_submission(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_reject_legacy_id_submission(uuid, text) TO authenticated;

COMMIT;
