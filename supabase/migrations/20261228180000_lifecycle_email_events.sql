-- Product events for Resend email automations: `user.signed_up` starts an
-- onboarding series and `bounty.posted` ends it. Nothing sent either one, so no
-- automation triggered by them could run.
--
-- Changes: an outbox table, triggers on profiles and bounties that only queue a
-- row, and a one-minute cron that hands due rows to the
-- lifecycle-email-events Edge Function. The function sends nothing unless its
-- LIFECYCLE_EMAIL_EVENTS_ENABLED secret is 'true'.
--
-- A signup is held for an hour so onboarding can record the person's role, and
-- released at once when onboarding completes.
--
-- Apply order: this migration BEFORE the merge that deploys the function. The
-- pre-deploy RLS check fails while the manifest lists a table the database does
-- not have. Until the function exists, the cron's calls return 404 and the rows
-- are retried, then expire.
--
-- Rollback: supabase/rollbacks/production/20261228180000_lifecycle_email_events.down.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.lifecycle_email_events (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  event_name     text NOT NULL CHECK (event_name IN ('user.signed_up', 'bounty.posted')),
  -- The account for a signup, the bounty for a post: one event each.
  subject_id     uuid NOT NULL,
  payload        jsonb NOT NULL DEFAULT '{}'::jsonb,
  send_after     timestamptz NOT NULL DEFAULT now(),
  attempts       integer NOT NULL DEFAULT 0,
  sent_at        timestamptz,
  skipped_reason text,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_name, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_lifecycle_email_events_due
  ON public.lifecycle_email_events (send_after)
  WHERE sent_at IS NULL AND skipped_reason IS NULL;

ALTER TABLE public.lifecycle_email_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.lifecycle_email_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.lifecycle_email_events TO service_role;

-- The queueing functions run inside signup and bounty posting. Nothing here may
-- fail either one, so every error is swallowed.
CREATE OR REPLACE FUNCTION public.queue_lifecycle_signup_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  BEGIN
    IF TG_OP = 'INSERT' THEN
      -- Only a profile created alongside its auth user is a signup.
      IF EXISTS (
        SELECT 1 FROM auth.users u
        WHERE u.id = NEW.id AND u.created_at > now() - interval '1 day'
      ) THEN
        INSERT INTO public.lifecycle_email_events (user_id, event_name, subject_id, send_after)
        VALUES (NEW.id, 'user.signed_up', NEW.id, now() + interval '1 hour')
        ON CONFLICT (event_name, subject_id) DO NOTHING;
      END IF;
    ELSIF NEW.onboarding_completed IS TRUE AND OLD.onboarding_completed IS DISTINCT FROM TRUE THEN
      UPDATE public.lifecycle_email_events
      SET send_after = now()
      WHERE event_name = 'user.signed_up' AND subject_id = NEW.id
        AND sent_at IS NULL AND skipped_reason IS NULL;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'queue_lifecycle_signup_event(%): % (%)', NEW.id, SQLERRM, SQLSTATE;
  END;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.queue_lifecycle_bounty_posted_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_poster uuid;
BEGIN
  BEGIN
    v_poster := COALESCE(NEW.poster_id, NEW.user_id);
    IF v_poster IS NOT NULL AND NEW.is_test IS NOT TRUE THEN
      INSERT INTO public.lifecycle_email_events (user_id, event_name, subject_id, payload)
      VALUES (
        v_poster,
        'bounty.posted',
        NEW.id,
        jsonb_build_object(
          'bounty_id', NEW.id,
          'is_first', NOT EXISTS (
            SELECT 1 FROM public.bounties b WHERE b.poster_id = v_poster AND b.id <> NEW.id
          )
        )
      )
      ON CONFLICT (event_name, subject_id) DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'queue_lifecycle_bounty_posted_event(%): % (%)', NEW.id, SQLERRM, SQLSTATE;
  END;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.queue_lifecycle_signup_event() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.queue_lifecycle_bounty_posted_event() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_queue_lifecycle_signup_event ON public.profiles;
CREATE TRIGGER trg_queue_lifecycle_signup_event
  AFTER INSERT OR UPDATE OF onboarding_completed ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.queue_lifecycle_signup_event();

DROP TRIGGER IF EXISTS trg_queue_lifecycle_bounty_posted_event ON public.bounties;
CREATE TRIGGER trg_queue_lifecycle_bounty_posted_event
  AFTER INSERT ON public.bounties
  FOR EACH ROW EXECUTE FUNCTION public.queue_lifecycle_bounty_posted_event();

CREATE OR REPLACE FUNCTION public.drain_lifecycle_email_events()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_url text;
  v_key text;
  v_row record;
BEGIN
  -- A late onboarding email is worse than none.
  UPDATE public.lifecycle_email_events
  SET skipped_reason = 'expired'
  WHERE sent_at IS NULL AND skipped_reason IS NULL
    AND created_at < now() - interval '2 days';

  SELECT decrypted_secret INTO v_url
  FROM vault.decrypted_secrets WHERE name = 'SUPABASE_URL';
  SELECT decrypted_secret INTO v_key
  FROM vault.decrypted_secrets WHERE name = 'SUPABASE_SERVICE_ROLE_KEY';

  IF v_url IS NULL OR v_key IS NULL THEN
    RAISE WARNING 'drain_lifecycle_email_events: missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in vault';
    RETURN;
  END IF;

  -- A small batch: the email provider's rate limit is shared with sign-in codes.
  FOR v_row IN
    SELECT id
    FROM public.lifecycle_email_events
    WHERE sent_at IS NULL AND skipped_reason IS NULL
      AND attempts < 5
      AND send_after <= now()
    ORDER BY send_after
    LIMIT 5
    FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM net.http_post(
      url := v_url || '/functions/v1/lifecycle-email-events',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_key
      ),
      body := jsonb_build_object('id', v_row.id)
    );

    UPDATE public.lifecycle_email_events
    SET attempts = attempts + 1,
        send_after = now() + interval '5 minutes'
    WHERE id = v_row.id;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.drain_lifecycle_email_events() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.drain_lifecycle_email_events() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'drain-lifecycle-email-events') THEN
      PERFORM cron.unschedule('drain-lifecycle-email-events');
    END IF;
    PERFORM cron.schedule(
      'drain-lifecycle-email-events',
      '* * * * *',
      'select public.drain_lifecycle_email_events()'
    );
  ELSE
    RAISE WARNING 'pg_cron and/or pg_net unavailable; lifecycle email events were not scheduled';
  END IF;

  IF to_regclass('public.job_health_expectations') IS NOT NULL THEN
    INSERT INTO public.job_health_expectations (job_name, max_silence, probe_sql, description)
    VALUES (
      'drain-lifecycle-email-events',
      '2 hours',
      $q$SELECT COALESCE(min(created_at), now()) FROM public.lifecycle_email_events
         WHERE sent_at IS NULL AND skipped_reason IS NULL$q$,
      'lifecycle-email-events queue: stale if a queued event is neither sent nor skipped'
    )
    ON CONFLICT (job_name) DO UPDATE
      SET max_silence = EXCLUDED.max_silence, probe_sql = EXCLUDED.probe_sql,
          description = EXCLUDED.description;
  END IF;
END;
$$;

COMMIT;
