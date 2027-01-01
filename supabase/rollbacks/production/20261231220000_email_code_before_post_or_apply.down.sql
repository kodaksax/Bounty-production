-- Rollback for supabase/migrations/20261231220000_email_code_before_post_or_apply.sql.
-- Removes the refusal triggers and functions. The two columns stay (dropping
-- them would lose who already confirmed); with no function reading them they
-- do nothing.

BEGIN;

DROP TRIGGER IF EXISTS a00_bounties_require_email_code ON public.bounties;
DROP TRIGGER IF EXISTS a00_bounty_requests_require_email_code ON public.bounty_requests;
DROP FUNCTION IF EXISTS public.fn_require_email_code_before_insert();
DROP FUNCTION IF EXISTS public.confirm_email_code();
DROP FUNCTION IF EXISTS public.email_code_status();
DROP FUNCTION IF EXISTS public.fn_email_code_required(uuid);
DROP TRIGGER IF EXISTS trg_profiles_guard_email_confirmed_by_code ON public.profiles;
DROP FUNCTION IF EXISTS public.fn_guard_email_confirmed_by_code();

COMMIT;
