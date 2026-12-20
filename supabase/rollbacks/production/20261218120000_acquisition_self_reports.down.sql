-- Rolls back 20261218120000_acquisition_self_reports.sql.
-- Deletes every self-reported answer. Export the table first if any matter.
-- The app keeps working without it: a failed save is logged and dropped.
BEGIN;
DROP TABLE IF EXISTS public.acquisition_self_reports;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261218120000';
COMMIT;
