-- FIN-02 follow-up (Admin Operations Audit, 2026-12-01): a way to add a
-- correction to an admin_action_log entry without editing it. The log is
-- append-only (trg_admin_action_log_append_only refuses UPDATE and DELETE), so
-- a correction is a new row that points at the original:
--
--   action_type        = 'correction_note'
--   corrects_action_id = the original row's id
--   admin_user_id      = the admin who wrote the note (auth.uid(), never a parameter)
--   reason             = the note text
--   target_*           = copied from the original, so filters by user,
--                        transaction or bounty find the note too
--
-- admin_add_action_log_note(p_action_id, p_note) is the only writer:
-- SECURITY DEFINER, admin_assert_role() first, authenticated EXECUTE only.
-- Notes cannot be attached to notes. Calling it twice with the same text on
-- the same entry returns the existing note instead of adding a duplicate.
--
-- This migration writes no notes. The 2026-11-13 adjustment rows are left for
-- the owner to annotate once it is known who ran them.
--
-- Depends on 20261207220100 (target_bounty_id). Rollback:
-- supabase/rollbacks/{staging,production}/<this file>.down.sql

ALTER TABLE public.admin_action_log
  ADD COLUMN IF NOT EXISTS corrects_action_id uuid REFERENCES public.admin_action_log(id);

CREATE INDEX IF NOT EXISTS idx_admin_action_log_corrects
  ON public.admin_action_log (corrects_action_id)
  WHERE corrects_action_id IS NOT NULL;

-- The list also carries 'release_review_approve' / 'release_review_reject'
-- from 20261209120000_release_review_hold.sql, so this CHECK and that one are
-- identical and either migration can be applied after the other without
-- removing the other's action types.
ALTER TABLE public.admin_action_log DROP CONSTRAINT IF EXISTS admin_action_log_action_type_check;
ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_action_type_check
  CHECK (action_type = ANY (ARRAY[
    'force_retry_withdrawal', 'manual_balance_adjustment', 'mark_externally_settled_withdrawal',
    'reverse_stripe_transfer', 'run_stripe_balance_sync', 'acknowledge_reconciliation_finding',
    'account_status_change', 'role_change', 'id_verification_review', 'clear_earnings_hold',
    'correction_note', 'release_review_approve', 'release_review_reject'
  ]));

ALTER TABLE public.admin_action_log DROP CONSTRAINT IF EXISTS admin_action_log_note_link_check;
ALTER TABLE public.admin_action_log ADD CONSTRAINT admin_action_log_note_link_check
  CHECK ((action_type = 'correction_note') = (corrects_action_id IS NOT NULL));

CREATE OR REPLACE FUNCTION public.admin_add_action_log_note(p_action_id uuid, p_note text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_note     text := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_orig     public.admin_action_log%rowtype;
  v_existing uuid;
  v_id       uuid;
BEGIN
  PERFORM public.admin_assert_role();

  IF p_action_id IS NULL THEN
    RAISE EXCEPTION 'entry id is required' USING ERRCODE = '22023';
  END IF;
  IF v_note IS NULL OR length(v_note) > 2000 THEN
    RAISE EXCEPTION 'note must be 1-2000 characters' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_orig FROM public.admin_action_log l WHERE l.id = p_action_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit entry % not found', p_action_id USING ERRCODE = 'P0002';
  END IF;
  IF v_orig.action_type = 'correction_note' THEN
    RAISE EXCEPTION 'add the note to the original entry, not to another note' USING ERRCODE = '22023';
  END IF;

  -- One lock per entry so a double tap cannot add two copies.
  PERFORM pg_advisory_xact_lock(hashtextextended('admin_action_log_note:' || p_action_id::text, 0));

  SELECT l.id INTO v_existing
    FROM public.admin_action_log l
   WHERE l.corrects_action_id = p_action_id
     AND l.admin_user_id = auth.uid()
     AND l.reason = v_note;
  IF FOUND THEN
    RETURN v_existing;
  END IF;

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_transaction_id, target_bounty_id,
     amount, reason, result, corrects_action_id, metadata)
  VALUES (
    auth.uid(), 'correction_note', v_orig.target_user_id, v_orig.target_transaction_id, v_orig.target_bounty_id,
    NULL, v_note, 'success', p_action_id,
    jsonb_build_object(
      'corrects_action_type', v_orig.action_type,
      'corrects_created_at',  v_orig.created_at,
      'corrects_admin_user_id', v_orig.admin_user_id
    )
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_add_action_log_note(uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.admin_add_action_log_note(uuid, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.admin_add_action_log_note(uuid, text) TO authenticated, service_role;
