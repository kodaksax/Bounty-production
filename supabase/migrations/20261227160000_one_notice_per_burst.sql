-- One push for a burst, not one per message (#1192).
--
-- enqueue_bundled_notification promised to merge a burst (60 seconds for chat
-- messages, 10 minutes for offers on a job) into one notice. It could only
-- merge into a row that was still waiting, and nothing ever waited: the insert
-- trigger hands each row to the worker at once. In 30 days, 2 of 175 message
-- notices merged.
--
-- Now the first notice goes out at once, as before, and anything that follows
-- within the window joins one row that waits for the window to end. So five
-- messages in a minute are two pushes: the first, and then the rest together.
-- Nobody waits longer to hear that someone wrote, and a burst of offers keeps
-- its first push immediate too.
--
-- The waiting row is sent by drain_notifications_outbox, which already skips a
-- row until its scheduled_at. The insert trigger didn't, so it learns to.
--
-- Emails about chats wait the same way (process-notification/message-email.ts):
-- a row with data.notBefore, up to half an hour ahead, or until quiet hours
-- end. The outbox health probe counted a row's age from when it was written, so
-- it would have paged about rows that are waiting on purpose. It now counts
-- from when a row was due.
--
-- Apply this BEFORE deploying process-notification: the probe must know about
-- waiting emails before the first one is written. The deployed worker already
-- handles rows the drain sends later, so this is safe on its own.
--
-- Same signatures.
--
-- Rollback: supabase/rollbacks/production/20261227160000_one_notice_per_burst.down.sql

BEGIN;

CREATE OR REPLACE FUNCTION public.enqueue_bundled_notification(
  p_recipients jsonb,
  p_bundle_key text,
  p_bundle_window_seconds integer,
  p_title text,
  p_body text,
  p_data jsonb,
  p_bounty_id text DEFAULT NULL::text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_window      interval := make_interval(secs => p_bundle_window_seconds);
  v_existing_id uuid;
  v_previous    timestamptz;
BEGIN
  -- One is already waiting: it says this as well, newest words first. A row
  -- that should have gone long ago is left alone, so a stuck one can't swallow
  -- what comes after it.
  SELECT id INTO v_existing_id
  FROM public.notifications_outbox
  WHERE bundle_key = p_bundle_key
    AND status = 'pending'
    AND created_at > now() - v_window - interval '5 minutes'
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE SKIP LOCKED;

  IF v_existing_id IS NOT NULL THEN
    UPDATE public.notifications_outbox
    SET count = count + 1,
        title = p_title,
        body = p_body,
        data = p_data,
        updated_at = now()
    WHERE id = v_existing_id;
    RETURN;
  END IF;

  -- None waiting. If one went out within the window, this waits for its end.
  SELECT max(created_at) INTO v_previous
  FROM public.notifications_outbox
  WHERE bundle_key = p_bundle_key
    AND created_at > now() - v_window;

  INSERT INTO public.notifications_outbox
    (recipients, bundle_key, count, title, body, data, bounty_id, status, scheduled_at)
  VALUES
    (p_recipients, p_bundle_key, 1, p_title, p_body, p_data, p_bounty_id, 'pending',
     COALESCE(v_previous + v_window, now()));
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_dispatch_notification_outbox()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_url     text;
  v_key     text;
  v_request bigint;
BEGIN
  -- Waiting for its time: the drain sends it when it is due.
  IF NEW.scheduled_at > now() THEN
    RETURN NULL;
  END IF;

  SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'SUPABASE_URL';
  SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'SUPABASE_SERVICE_ROLE_KEY';
  IF v_url IS NULL OR v_key IS NULL THEN
    RAISE WARNING 'fn_dispatch_notification_outbox: vault SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing; % waits for the drain', NEW.id;
    RETURN NULL;
  END IF;

  v_request := net.http_post(
    url     := v_url || '/functions/v1/process-notification',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
    body    := jsonb_build_object('id', NEW.id),
    timeout_milliseconds := 30000
  );
  INSERT INTO public.ops_http_requests (request_id, caller, target)
  VALUES (v_request, 'notifications_outbox_dispatch', 'process-notification');
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'fn_dispatch_notification_outbox failed for %: %; the drain will deliver it', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;

-- Only the database's own triggers call these. CREATE OR REPLACE keeps the
-- grants, so say it again here rather than rely on what each project has.
REVOKE ALL ON FUNCTION public.enqueue_bundled_notification(jsonb, text, integer, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_bundled_notification(jsonb, text, integer, text, text, jsonb, text) TO service_role;
REVOKE ALL ON FUNCTION public.fn_dispatch_notification_outbox() FROM PUBLIC, anon, authenticated;

UPDATE public.job_health_expectations
   SET probe_sql = $q$SELECT COALESCE(min(GREATEST(created_at, COALESCE((data ->> 'notBefore')::timestamptz, created_at))), now())
      FROM public.notifications_outbox
      WHERE status NOT IN ('sent', 'superseded') AND created_at > now() - interval '7 days'$q$,
       description = 'process-notification queue: stale if any row from the last 7 days is still unsent 15 minutes after it was due (p99 send latency is ~17s)'
 WHERE job_name = 'drain-notifications-outbox';

COMMIT;
