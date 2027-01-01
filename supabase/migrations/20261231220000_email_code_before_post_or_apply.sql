-- New email accounts confirm their address with a code before they post a job
-- or make an offer.
--
-- Why: email sign-up creates the account already marked confirmed
-- (supabase/functions/auth, email_confirm: true) and signs straight in, so an
-- address is never checked. Anyone can sign up with an address they don't
-- own, and notices and receipts then go to a stranger or nowhere.
--
-- What changes:
--   * profiles.email_confirmed_by_code_at: when the person typed a code
--     emailed to their address.
--   * posting_policy_config.email_code_required_since: the switch. NULL (the
--     default) means off, and then nothing below refuses anything. When set,
--     accounts created at or after it must confirm before posting or offering.
--     Accounts created before it are never asked.
--   * fn_email_code_required(uid): true only for an account that (a) was
--     created on or after the switch, (b) signed up with email and a password
--     (Apple and Google already confirm the address), (c) is not internal and
--     (d) has not confirmed yet.
--   * email_code_status(): the signed-in person's own answer, for the app.
--   * confirm_email_code(): records the confirmation. It only works from a
--     session that came from an emailed code in the last 15 minutes (the
--     session's amr claim says 'otp'), so typing the code is the only way to
--     get the stamp.
--   * BEFORE INSERT triggers on bounties and bounty_requests refuse with
--     "email_code_required" while fn_email_code_required is true. Calls
--     with no signed-in user (service role, cron, admin tools) are not checked.
--
-- The code itself is Supabase's email sign-in code (signInWithOtp with
-- shouldCreateUser false, then verifyOtp type 'email'), sent through the
-- existing Send Email hook (send-auth-email, Resend "Sign In Code" template).
-- No new email sender and no new Edge Function.
--
-- Old app versions: they have no code screen. Leave the switch off until the
-- app version with the screen is the oldest one allowed (update gate, #1356),
-- or a new email account on an old build can't post or offer.
--
-- Order: apply any time; with the switch off it changes nothing for anyone.
-- The app change in the same PR reads email_code_status(), which answers
-- "not required" while the switch is off.
--
-- Rollback: supabase/rollbacks/production/20261231220000_email_code_before_post_or_apply.down.sql
-- Checked by scripts/verify-email-code-gate-pglite.mjs.

BEGIN;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS email_confirmed_by_code_at timestamptz;

COMMENT ON COLUMN public.profiles.email_confirmed_by_code_at IS
  'When this person typed a code emailed to their address (confirm_email_code). NULL = never. Written only by confirm_email_code.';

ALTER TABLE public.posting_policy_config
  ADD COLUMN IF NOT EXISTS email_code_required_since timestamptz;

COMMENT ON COLUMN public.posting_policy_config.email_code_required_since IS
  'Switch for the email code before posting or offering. NULL = off. When set, email-and-password accounts created at or after this time must confirm their email with a code first (fn_email_code_required).';

-- Nobody but confirm_email_code may write the stamp: a client could otherwise
-- set it on their own profile row.
CREATE OR REPLACE FUNCTION public.fn_guard_email_confirmed_by_code()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  IF NEW.email_confirmed_by_code_at IS DISTINCT FROM OLD.email_confirmed_by_code_at
     AND COALESCE(current_setting('bounty.email_code_confirming', true), '') <> 'on'
     AND auth.uid() IS NOT NULL THEN
    NEW.email_confirmed_by_code_at := OLD.email_confirmed_by_code_at;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_profiles_guard_email_confirmed_by_code ON public.profiles;
CREATE TRIGGER trg_profiles_guard_email_confirmed_by_code
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_email_confirmed_by_code();

CREATE OR REPLACE FUNCTION public.fn_email_code_required(p_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT COALESCE((
    SELECT true
      FROM public.posting_policy_config c
      JOIN public.profiles p ON p.id = p_uid
      JOIN auth.users u ON u.id = p_uid
     WHERE c.email_code_required_since IS NOT NULL
       AND p.created_at >= c.email_code_required_since
       AND p.email_confirmed_by_code_at IS NULL
       AND COALESCE(p.is_internal, false) = false
       -- email-and-password only: Apple and Google confirm the address
       AND COALESCE(u.raw_app_meta_data->>'provider', 'email') = 'email'
       AND NOT (COALESCE(u.raw_app_meta_data->'providers', '[]'::jsonb) ?| ARRAY['apple', 'google'])
     LIMIT 1
  ), false)
$function$;

COMMENT ON FUNCTION public.fn_email_code_required(uuid) IS
  'True when this account must confirm its email with a code before posting or offering. Always false while posting_policy_config.email_code_required_since is NULL.';

REVOKE ALL ON FUNCTION public.fn_email_code_required(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_email_code_required(uuid) TO service_role;

-- The app asks before it shows the post or offer step.
CREATE OR REPLACE FUNCTION public.email_code_status()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT jsonb_build_object(
    'required', CASE WHEN auth.uid() IS NULL THEN false ELSE public.fn_email_code_required(auth.uid()) END
  )
$function$;

REVOKE ALL ON FUNCTION public.email_code_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.email_code_status() TO authenticated, service_role;

-- Called right after verifyOtp succeeds. The session's amr claim must show an
-- email code ('otp', or 'magiclink' on older auth servers) from the last 15
-- minutes.
CREATE OR REPLACE FUNCTION public.confirm_email_code()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_ok  boolean;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_signed_in' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM jsonb_array_elements(COALESCE(auth.jwt()->'amr', '[]'::jsonb)) a
     WHERE a->>'method' IN ('otp', 'magiclink')
       AND (a->>'timestamp') ~ '^[0-9]+$'
       AND to_timestamp((a->>'timestamp')::bigint) >= now() - interval '15 minutes'
  ) INTO v_ok;

  IF NOT v_ok THEN
    RAISE EXCEPTION 'email_code_not_verified: Enter the code from your email first.' USING ERRCODE = 'P0001';
  END IF;

  PERFORM set_config('bounty.email_code_confirming', 'on', true);
  UPDATE public.profiles
     SET email_confirmed_by_code_at = COALESCE(email_confirmed_by_code_at, now())
   WHERE id = v_uid;
  PERFORM set_config('bounty.email_code_confirming', '', true);

  RETURN jsonb_build_object('confirmed', true);
END;
$function$;

REVOKE ALL ON FUNCTION public.confirm_email_code() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_email_code() TO authenticated, service_role;

-- The refusal itself, on both inserts.
CREATE OR REPLACE FUNCTION public.fn_require_email_code_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  IF auth.uid() IS NOT NULL AND public.fn_email_code_required(auth.uid()) THEN
    RAISE EXCEPTION 'email_code_required: Confirm your email to continue.'
      USING ERRCODE = 'P0001', HINT = 'email_code_required';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_require_email_code_before_insert() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS a00_bounties_require_email_code ON public.bounties;
CREATE TRIGGER a00_bounties_require_email_code
  BEFORE INSERT ON public.bounties
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_require_email_code_before_insert();

DROP TRIGGER IF EXISTS a00_bounty_requests_require_email_code ON public.bounty_requests;
CREATE TRIGGER a00_bounty_requests_require_email_code
  BEFORE INSERT ON public.bounty_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_require_email_code_before_insert();

COMMIT;
