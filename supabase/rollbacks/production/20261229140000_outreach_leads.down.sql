-- Rollback for 20261229140000_outreach_leads.sql. Drops the outreach tables
-- and everything logged in them; export them first if the rows matter.
BEGIN;
DROP VIEW IF EXISTS public.v_outreach_funnel;
DROP TABLE IF EXISTS public.outreach_touches;
DROP TABLE IF EXISTS public.outreach_leads;
DROP FUNCTION IF EXISTS public.fn_outreach_leads_touch_updated_at();
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261229140000';
COMMIT;
