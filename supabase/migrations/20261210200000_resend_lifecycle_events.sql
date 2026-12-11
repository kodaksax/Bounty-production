-- Resend `user.signed_up` event for the "Senior guide · Welcome series".
--
-- Fires when a role is first picked during onboarding. A database trigger, so
-- the app needs no change and builds already installed are covered. The call is
-- made by the resend-lifecycle edge function; pg_net sends it after commit, and
-- any error here is swallowed, so a profile write is never blocked.
--
-- Once per user: resend_signed_up_events. Resend's idempotency keys expire
-- after 24 hours, so they cannot do this alone. A call that fails after the row
-- is written is not retried later; delete the row and have the role set again
-- to resend.
--
-- Not sent for: a role inferred from a first post or application (onboarding is
-- already complete by then), or anyone who had a role before this migration.
--
-- A name entered after the role (the poster profile step) updates the Resend
-- contact so later emails in the series greet by name.
--
-- Deploy the resend-lifecycle function and enable the automation in Resend
-- BEFORE applying this: a user whose event arrives while the automation is
-- disabled is recorded here and never enters the series.
--
-- DOWN:
--   DROP TRIGGER IF EXISTS trg_profiles_zz_resend_lifecycle ON public.profiles;
--   DROP FUNCTION IF EXISTS public.fn_resend_profile_lifecycle();
--   DROP TABLE IF EXISTS public.resend_signed_up_events;

BEGIN;

CREATE TABLE IF NOT EXISTS public.resend_signed_up_events (
  user_id    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role       text NOT NULL,
  source     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.resend_signed_up_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.resend_signed_up_events FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_resend_profile_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_url      text;
  v_key      text;
  v_source   text;
  v_body     jsonb;
  v_picked   boolean;
  v_inserted integer;
BEGIN
  v_picked := NEW.primary_role IN ('poster', 'hunter');
  IF v_picked AND TG_OP = 'UPDATE' THEN
    v_picked := OLD.primary_role IS NULL AND NOT COALESCE(OLD.onboarding_completed, false);
  END IF;

  IF NOT COALESCE(v_picked, false) THEN
    -- Only a new name on someone already in the series is of interest.
    IF TG_OP <> 'UPDATE'
       OR NEW.display_name IS NOT DISTINCT FROM OLD.display_name
       OR COALESCE(btrim(NEW.display_name), '') = ''
       OR NOT EXISTS (SELECT 1 FROM public.resend_signed_up_events e WHERE e.user_id = NEW.id) THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'SUPABASE_URL';
  SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'SUPABASE_SERVICE_ROLE_KEY';
  IF v_url IS NULL OR v_key IS NULL THEN
    RAISE WARNING 'fn_resend_profile_lifecycle: missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in vault (user %)', NEW.id;
    RETURN NULL;
  END IF;

  IF v_picked THEN
    -- Browsers send Origin on this cross-origin write; the native app does not.
    v_source := CASE
      WHEN COALESCE(NULLIF(current_setting('request.headers', true), '')::jsonb ->> 'origin', '') <> '' THEN 'web'
      ELSE 'app'
    END;
    INSERT INTO public.resend_signed_up_events (user_id, role, source)
    VALUES (NEW.id, NEW.primary_role, v_source)
    ON CONFLICT (user_id) DO NOTHING;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    IF v_inserted = 0 THEN
      RETURN NULL;
    END IF;
    v_body := jsonb_build_object('action', 'signed_up', 'userId', NEW.id, 'role', NEW.primary_role, 'source', v_source);
  ELSE
    v_body := jsonb_build_object('action', 'name_changed', 'userId', NEW.id);
  END IF;

  PERFORM net.http_post(
    url     := v_url || '/functions/v1/resend-lifecycle',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
    body    := v_body
  );
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_resend_profile_lifecycle failed for user %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_resend_profile_lifecycle() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_profiles_zz_resend_lifecycle ON public.profiles;
CREATE TRIGGER trg_profiles_zz_resend_lifecycle
  AFTER INSERT OR UPDATE OF primary_role, display_name ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.fn_resend_profile_lifecycle();

COMMIT;
