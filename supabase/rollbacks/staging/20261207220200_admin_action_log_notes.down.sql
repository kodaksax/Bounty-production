-- Rollback of 20261207220200_admin_action_log_notes.sql.
--
-- Drops the note RPC. Any correction_note rows already written stay (the log
-- is append-only), so the CHECK constraint keeps 'correction_note' and the
-- corrects_action_id column stays. Nothing else depends on them.

DROP FUNCTION IF EXISTS public.admin_add_action_log_note(uuid, text);
