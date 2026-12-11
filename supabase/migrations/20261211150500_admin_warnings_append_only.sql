-- Warnings are append-only; a mistaken one is revoked with a reason (SEC-07).
--
-- Before this, policy "Admins can manage warnings" (FOR ALL) let any admin
-- edit or delete a warning, and admin_id was whatever the client sent. A
-- warning is itself a record of a decision, so it must not change after the
-- fact. Prod on 2026-12-11: 12 warnings.
--
-- Adds:
--   admin_warnings.revoked_at / revoked_by / revoke_reason
--   fn_admin_warnings_append_only (BEFORE INSERT/UPDATE/DELETE, TRUNCATE):
--     INSERT  from a JWT caller: admin_id is forced to auth.uid(); a warning
--             can't be born revoked.
--     UPDATE  refused, except (a) the one revoke step inside
--             admin_revoke_warning, (b) a change to is_read alone, (c) FK
--             cascades nulling admin_id / bounty_id / revoked_by when an
--             account or job is deleted.
--     DELETE  refused, except FK cascades (account deletion removes the
--             person's warnings, as before).
--     TRUNCATE refused.
--   admin_revoke_warning(p_warning_id, p_reason): sets the revoke columns and
--     writes admin_action_log 'warning_revoked'. Revoking a revoked warning is
--     a no-op. The person is not notified (see PR: left for later).
--   Policies: "Admins can manage warnings" (ALL) is replaced by SELECT and
--     INSERT policies for admins. Table grants: anon loses everything;
--     authenticated keeps SELECT and INSERT only.
--
-- The trigger applies to every role, service_role included: there is no
-- backend path that edits or deletes a warning today (checked: the only
-- server function that deletes them is handle_user_deletion_cleanup_hard, a
-- trigger function attached to nothing on staging; account deletion removes
-- warnings through the profiles FK cascade).
--
-- ORDER: after 20261211150000 (action type 'warning_revoked').
-- DOWN: supabase/rollbacks/{staging,production}/20261211150500_admin_warnings_append_only.down.sql

ALTER TABLE public.admin_warnings
  ADD COLUMN IF NOT EXISTS revoked_at    timestamptz,
  ADD COLUMN IF NOT EXISTS revoked_by    uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS revoke_reason text;

ALTER TABLE public.admin_warnings DROP CONSTRAINT IF EXISTS admin_warnings_revoke_shape;
ALTER TABLE public.admin_warnings ADD CONSTRAINT admin_warnings_revoke_shape CHECK (
  (revoked_at IS NULL AND revoke_reason IS NULL)
  OR (revoked_at IS NOT NULL AND length(btrim(revoke_reason)) BETWEEN 1 AND 500)
);

-- ── Append-only guard ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_admin_warnings_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_jwt boolean := COALESCE(auth.role(), '') IN ('authenticated', 'anon');
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'admin_warnings is append-only' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by IS NOT NULL OR NEW.revoke_reason IS NOT NULL THEN
      RAISE EXCEPTION 'a new warning cannot be revoked already' USING ERRCODE = '22023';
    END IF;
    IF v_jwt THEN
      NEW.admin_id := auth.uid();
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    -- FK cascades (account deletion) run one level down, inside the RI trigger.
    IF pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'warnings cannot be deleted; revoke it with a reason instead'
      USING ERRCODE = '42501', HINT = 'admin_revoke_warning(warning_id, reason)';
  END IF;

  -- UPDATE
  -- (c) FK ON DELETE SET NULL from profiles / bounties / auth.users.
  IF pg_trigger_depth() > 1
     AND NEW.id = OLD.id AND NEW.user_id = OLD.user_id
     AND NEW.violation_type = OLD.violation_type AND NEW.message = OLD.message
     AND NEW.created_at = OLD.created_at AND NEW.is_read = OLD.is_read
     AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
     AND NEW.revoke_reason IS NOT DISTINCT FROM OLD.revoke_reason
     AND (NEW.admin_id IS NOT DISTINCT FROM OLD.admin_id OR NEW.admin_id IS NULL)
     AND (NEW.bounty_id IS NOT DISTINCT FROM OLD.bounty_id OR NEW.bounty_id IS NULL)
     AND (NEW.revoked_by IS NOT DISTINCT FROM OLD.revoked_by OR NEW.revoked_by IS NULL) THEN
    RETURN NEW;
  END IF;

  -- Everything the warning said stays as it was.
  IF NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id
     OR NEW.admin_id IS DISTINCT FROM OLD.admin_id
     OR NEW.bounty_id IS DISTINCT FROM OLD.bounty_id
     OR NEW.violation_type <> OLD.violation_type OR NEW.message <> OLD.message
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'warnings cannot be edited; revoke it with a reason and issue a new one'
      USING ERRCODE = '42501', HINT = 'admin_revoke_warning(warning_id, reason)';
  END IF;

  -- (a) The revoke step, once, inside admin_revoke_warning.
  IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
     OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by
     OR NEW.revoke_reason IS DISTINCT FROM OLD.revoke_reason THEN
    IF current_setting('app.warning_revoke', true) = 'on'
       AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
       AND NEW.is_read = OLD.is_read THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'a warning is revoked once, with admin_revoke_warning' USING ERRCODE = '42501';
  END IF;

  -- (b) Only is_read changed (or nothing did).
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_admin_warnings_append_only() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_admin_warnings_append_only ON public.admin_warnings;
CREATE TRIGGER trg_admin_warnings_append_only
  BEFORE INSERT OR UPDATE OR DELETE ON public.admin_warnings
  FOR EACH ROW EXECUTE FUNCTION public.fn_admin_warnings_append_only();
DROP TRIGGER IF EXISTS trg_admin_warnings_no_truncate ON public.admin_warnings;
CREATE TRIGGER trg_admin_warnings_no_truncate
  BEFORE TRUNCATE ON public.admin_warnings
  FOR EACH STATEMENT EXECUTE FUNCTION public.fn_admin_warnings_append_only();

-- ── Policies and grants ───────────────────────────────────────────────────
DROP POLICY IF EXISTS "Admins can manage warnings" ON public.admin_warnings;
DROP POLICY IF EXISTS "Admins can read warnings" ON public.admin_warnings;
DROP POLICY IF EXISTS "Admins can issue warnings" ON public.admin_warnings;
CREATE POLICY "Admins can read warnings" ON public.admin_warnings
  FOR SELECT TO authenticated
  USING ((SELECT public.is_admin()));
CREATE POLICY "Admins can issue warnings" ON public.admin_warnings
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_admin()) AND admin_id = auth.uid());

REVOKE ALL ON public.admin_warnings FROM anon;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.admin_warnings FROM authenticated;
GRANT SELECT, INSERT ON public.admin_warnings TO authenticated;

-- ── Revoke ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_revoke_warning(p_warning_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_admin  uuid := auth.uid();
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_w      public.admin_warnings;
  v_log    uuid;
BEGIN
  PERFORM public.admin_assert_role();
  IF length(v_reason) = 0 OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'A reason of 1 to 500 characters is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_w FROM public.admin_warnings WHERE id = p_warning_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warning not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_w.revoked_at IS NOT NULL THEN
    RETURN to_jsonb(v_w) || jsonb_build_object('already_revoked', true);
  END IF;

  PERFORM set_config('app.warning_revoke', 'on', true);
  UPDATE public.admin_warnings
     SET revoked_at = now(), revoked_by = v_admin, revoke_reason = v_reason
   WHERE id = p_warning_id
  RETURNING * INTO v_w;
  PERFORM set_config('app.warning_revoke', 'off', true);

  INSERT INTO public.admin_action_log
    (admin_user_id, action_type, target_user_id, target_bounty_id, reason, result, metadata)
  VALUES (
    v_admin, 'warning_revoked', v_w.user_id, v_w.bounty_id, v_reason, 'success',
    jsonb_build_object('warning_id', v_w.id, 'violation_type', v_w.violation_type,
                       'issued_at', v_w.created_at, 'issued_by', v_w.admin_id))
  RETURNING id INTO v_log;

  RETURN to_jsonb(v_w) || jsonb_build_object('action_log_id', v_log);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_revoke_warning(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_revoke_warning(uuid, text) TO authenticated;
