-- Rollback for 20261211200200_admin_money_reads.sql (FIN-12/14/15/08).
-- Drops the read-only Money RPCs and their internal helpers. Nothing else
-- uses them; the Money screen then shows "couldn't check" on every tab.
BEGIN;
DROP FUNCTION IF EXISTS public.admin_money_summary(text, integer);
DROP FUNCTION IF EXISTS public.admin_money_disputes(text, integer);
DROP FUNCTION IF EXISTS public.admin_money_funding(text, integer);
DROP FUNCTION IF EXISTS public.admin_money_payouts(text, integer);
DROP FUNCTION IF EXISTS public.admin_money_releases(text, integer);
DROP FUNCTION IF EXISTS public.admin_money_held(text);
DROP FUNCTION IF EXISTS public.fn_admin_num(text);
DROP FUNCTION IF EXISTS public.fn_admin_user_class(uuid);
DROP FUNCTION IF EXISTS public.fn_admin_money_class(text);
COMMIT;
