-- Snooze for the admin Today inbox (Admin Operations Audit 2026-12-01: OPS-01).
--
-- An admin can hide one inbox item for 24 hours with a note saying why. The
-- inbox (admin_needs_attention, next migration) returns snoozed items with
-- snoozed_until set, so the screen can show them apart and never loses them.
--
--   admin_attention_snoozes   one row per snooze. Never updated or deleted:
--                             a later snooze of the same item simply ends
--                             later, and the latest snoozed_until wins.
--   admin_snooze_attention_item(p_item_key, p_note, p_hours default 24)
--                             admin only. Writes the snooze and one
--                             admin_action_log row ('attention_snoozed') so it
--                             shows in the Audit Log. Returns snoozed_until.
--
-- item_key is the inbox row's key, '<bucket>:<id>' (e.g. 'B2:<bounty uuid>',
-- 'B10:reports'). It is not validated against live rows: an item may have
-- left the inbox between the read and the tap, and the snooze is harmless.
--
-- Nothing here moves money or changes a bounty, offer or person.
--
-- DOWN (run after the admin_needs_attention down):
--   DROP FUNCTION IF EXISTS public.admin_snooze_attention_item(text, text, integer);
--   DROP TABLE IF EXISTS public.admin_attention_snoozes;
--   -- Only if no 'attention_snoozed' rows exist (the log is append-only):
--   ALTER TABLE public.admin_action_log DROP CONSTRAINT admin_action_log_action_type_check;
--   ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check
--     CHECK (action_type = ANY (ARRAY['force_retry_withdrawal','manual_balance_adjustment',
--       'mark_externally_settled_withdrawal','reverse_stripe_transfer','run_stripe_balance_sync',
--       'acknowledge_reconciliation_finding','account_status_change','role_change',
--       'id_verification_review','clear_earnings_hold','correction_note',
--       'release_review_approve','release_review_reject']));

BEGIN;

CREATE TABLE IF NOT EXISTS public.admin_attention_snoozes (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  item_key      text        NOT NULL CHECK (item_key ~ '^B([1-9]|10):.+$'),
  snoozed_until timestamptz NOT NULL,
  note          text        NOT NULL CHECK (length(btrim(note)) BETWEEN 1 AND 500),
  admin_id      uuid        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_attention_snoozes_key_until_idx
  ON public.admin_attention_snoozes (item_key, snoozed_until DESC);

-- Read and written only through SECURITY DEFINER admin RPCs.
ALTER TABLE public.admin_attention_snoozes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_attention_snoozes FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.admin_attention_snoozes IS
  'Admin Today inbox snoozes. Append-only by convention; latest snoozed_until per item_key wins. See 20261210140000.';

-- Same list as prod and staging on 2026-12-10, plus attention_snoozed.
ALTER TABLE public.admin_action_log DROP CONSTRAINT IF EXISTS admin_action_log_action_type_check;
ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check
  CHECK (action_type = ANY (ARRAY[
    'force_retry_withdrawal'::text,
    'manual_balance_adjustment'::text,
    'mark_externally_settled_withdrawal'::text,
    'reverse_stripe_transfer'::text,
    'run_stripe_balance_sync'::text,
    'acknowledge_reconciliation_finding'::text,
    'account_status_change'::text,
    'role_change'::text,
    'id_verification_review'::text,
    'clear_earnings_hold'::text,
    'correction_note'::text,
    'release_review_approve'::text,
    'release_review_reject'::text,
    'attention_snoozed'::text
  ]));

CREATE OR REPLACE FUNCTION public.admin_snooze_attention_item(
  p_item_key text,
  p_note     text,
  p_hours    integer DEFAULT 24
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin  uuid := auth.uid();
  v_until  timestamptz;
  v_note   text := btrim(COALESCE(p_note, ''));
  v_target text;
  v_bounty uuid;
  v_poster uuid;
BEGIN
  PERFORM public.admin_assert_role();

  IF p_item_key IS NULL OR p_item_key !~ '^B([1-9]|10):.+$' THEN
    RAISE EXCEPTION 'p_item_key must look like B<n>:<id>' USING ERRCODE = '22023';
  END IF;
  IF length(v_note) = 0 OR length(v_note) > 500 THEN
    RAISE EXCEPTION 'A note of 1 to 500 characters is required' USING ERRCODE = '22023';
  END IF;
  IF p_hours IS NULL OR p_hours < 1 OR p_hours > 168 THEN
    RAISE EXCEPTION 'p_hours must be between 1 and 168' USING ERRCODE = '22023';
  END IF;

  v_until  := now() + make_interval(hours => p_hours);
  v_target := split_part(p_item_key, ':', 2);

  -- Bounty rows carry the bounty id; B10 rows carry a queue name.
  IF v_target ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT b.id, b.poster_id INTO v_bounty, v_poster FROM public.bounties b WHERE b.id = v_target::uuid;
  END IF;

  INSERT INTO public.admin_attention_snoozes (item_key, snoozed_until, note, admin_id)
  VALUES (p_item_key, v_until, v_note, v_admin);

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_bounty_id, target_user_id, reason, result, metadata)
  VALUES (
    v_admin,
    'attention_snoozed',
    v_bounty,
    -- target_user_id is NOT NULL. Same convention as the reconciliation
    -- acknowledge: the person concerned (the poster), else the admin.
    COALESCE(v_poster, v_admin),
    v_note,
    'success',
    jsonb_build_object('item_key', p_item_key, 'hours', p_hours, 'snoozed_until', v_until)
  );

  RETURN v_until;
END;
$$;

COMMENT ON FUNCTION public.admin_snooze_attention_item(text, text, integer) IS
  'Admin only. Hides one Today inbox item for p_hours (default 24) with a required note; logged to admin_action_log. See 20261210140000.';

-- Supabase grants EXECUTE to anon on new functions by default; REVOKE FROM
-- PUBLIC alone leaves that grant in place.
REVOKE ALL ON FUNCTION public.admin_snooze_attention_item(text, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_snooze_attention_item(text, text, integer) TO authenticated;

COMMIT;
