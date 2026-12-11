-- Rollback for 20261208025750_admin_metric_definitions.sql.
-- Run AFTER 20261208030214 and 20261208025854 are rolled back: both of those
-- call these functions.
BEGIN;
DROP FUNCTION IF EXISTS public.fn_admin_held_money();
DROP FUNCTION IF EXISTS public.fn_admin_bounty_facts();
DROP FUNCTION IF EXISTS public.fn_admin_bounty_classes();
COMMIT;
