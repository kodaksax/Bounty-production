-- Rolls back 20261227190000_activation_moments_in_progress.sql to the check
-- production had. NOT VALID keeps rows already marked in_progress.
BEGIN;
ALTER TABLE public.user_activation_moments
  DROP CONSTRAINT IF EXISTS user_activation_moments_status_check;
ALTER TABLE public.user_activation_moments
  ADD CONSTRAINT user_activation_moments_status_check CHECK (status IN
    ('pending', 'shown', 'dismissed', 'completed', 'expired', 'snoozed')) NOT VALID;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261227190000';
COMMIT;
