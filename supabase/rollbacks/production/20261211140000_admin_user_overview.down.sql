-- DOWN for 20261211140000_admin_user_overview. Read-only functions: nothing else to undo.
DROP FUNCTION IF EXISTS public.admin_user_overview(uuid);
DROP FUNCTION IF EXISTS public.fn_admin_notice_delivery(uuid, text, text, timestamptz);
