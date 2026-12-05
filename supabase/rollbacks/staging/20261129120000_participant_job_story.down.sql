-- Rollback for supabase/migrations/20261129120000_participant_job_story.sql
--
-- The migration only added public.get_job_story(uuid). It changed no table,
-- policy, grant or trigger, so dropping the function restores the previous
-- state exactly. The app falls back to the timestamp rebuild when the read
-- fails, so the job pages keep working after this runs.
--
-- Also delete the ledger row if the migration was recorded:
--   DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261129120000';

DROP FUNCTION IF EXISTS public.get_job_story(uuid);
