-- Rolls back 20261226120000_acquisition_dont_remember.sql.
-- NOT VALID keeps any 'dont_remember' answers already saved; new ones are
-- refused. The app keeps working: a failed save is logged and dropped.
BEGIN;
ALTER TABLE public.acquisition_self_reports
  DROP CONSTRAINT acquisition_self_reports_source_check;
ALTER TABLE public.acquisition_self_reports
  ADD CONSTRAINT acquisition_self_reports_source_check CHECK (source IN (
    'web_search','app_store','ai_assistant','instagram','facebook','tiktok',
    'reddit','nextdoor','flyer','friend','partner','other')) NOT VALID;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261226120000';
COMMIT;
