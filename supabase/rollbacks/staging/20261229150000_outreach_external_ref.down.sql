-- Rollback for 20261229150000_outreach_external_ref.sql. Drops external_ref
-- from both outreach tables; the leads and touches themselves stay.
BEGIN;
ALTER TABLE public.outreach_touches DROP COLUMN IF EXISTS external_ref;
ALTER TABLE public.outreach_leads DROP COLUMN IF EXISTS external_ref;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261229150000';
COMMIT;
