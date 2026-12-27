-- Rolls back 20261227200000_no_self_application.sql.
BEGIN;
ALTER TABLE public.bounty_requests
  DROP CONSTRAINT IF EXISTS bounty_requests_not_own_bounty;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261227200000';
COMMIT;
