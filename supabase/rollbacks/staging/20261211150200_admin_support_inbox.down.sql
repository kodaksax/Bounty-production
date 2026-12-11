-- DOWN for 20261211150200_admin_support_inbox. Run before the 150100 and
-- 150000 downs. Drops the inbox RPCs and helpers. support_case_notes and the
-- assignment columns hold history written by admins: they are kept unless
-- you uncomment the last block (the notes table is append-only, so DROP is
-- the only way to remove it).
BEGIN;
DROP FUNCTION IF EXISTS public.admin_support_cases(text, text, integer);
DROP FUNCTION IF EXISTS public.admin_support_case_notes(uuid);
DROP FUNCTION IF EXISTS public.admin_assign_support_case(uuid, uuid);
DROP FUNCTION IF EXISTS public.admin_add_support_case_note(uuid, text);
DROP FUNCTION IF EXISTS public.admin_reply_support_case(uuid, text);
DROP FUNCTION IF EXISTS public.admin_resolve_support_case(uuid, text);
DROP FUNCTION IF EXISTS public.admin_support_feedback(text, text, integer);
DROP FUNCTION IF EXISTS public.fn_admin_support_case_json(public.support_cases);
DROP FUNCTION IF EXISTS public.fn_support_case_class(uuid, uuid);
DROP FUNCTION IF EXISTS public.fn_admin_person_name(uuid);
-- DROP TABLE IF EXISTS public.support_case_notes;
-- DROP FUNCTION IF EXISTS public.fn_support_case_notes_append_only();
-- ALTER TABLE public.support_cases DROP COLUMN IF EXISTS assigned_to, DROP COLUMN IF EXISTS assigned_at;
COMMIT;
