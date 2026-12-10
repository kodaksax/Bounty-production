-- Rollback for 20261208025854_admin_overview.sql. The app's Dashboard and
-- Command Center call admin_overview(); roll the app back first or they show
-- "couldn't load".
BEGIN;
DROP FUNCTION IF EXISTS public.admin_completion_funnel(timestamptz, timestamptz, text);
DROP FUNCTION IF EXISTS public.admin_overview(timestamptz, timestamptz, text);
DROP FUNCTION IF EXISTS public.fn_admin_pivot_by_class(jsonb, text, text[]);
COMMIT;
