-- Rollback for 20261210140100_admin_needs_attention.sql. Run before the snooze rollback.
BEGIN;
DROP FUNCTION IF EXISTS public.admin_needs_attention(text);
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261210140100';
COMMIT;
