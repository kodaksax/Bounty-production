-- Production's status check on user_activation_moments is missing 'in_progress',
-- although 20260714d_add_user_activation_moments.sql defines it: that table was
-- created there from an earlier draft. So "started" is refused every time
-- (momentsService.markStarted), and a prompt the person already acted on comes
-- back. This makes the check the same everywhere; no rows change.

BEGIN;

ALTER TABLE public.user_activation_moments
  DROP CONSTRAINT IF EXISTS user_activation_moments_status_check;
ALTER TABLE public.user_activation_moments
  ADD CONSTRAINT user_activation_moments_status_check CHECK (status IN
    ('pending', 'shown', 'in_progress', 'dismissed', 'completed', 'expired', 'snoozed'));

COMMIT;
