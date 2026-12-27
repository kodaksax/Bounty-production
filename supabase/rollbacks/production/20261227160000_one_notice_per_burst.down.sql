-- Rollback for 20261227160000_one_notice_per_burst.sql
--
-- Restores both functions as they were live on staging on 2026-12-16: every
-- row goes to the worker as it is written, and a burst merges only while a row
-- happens to be unsent. Compare production's live bodies before using this
-- there. Rows already waiting are still sent by the drain.

BEGIN;

CREATE OR REPLACE FUNCTION public.enqueue_bundled_notification(p_recipients jsonb, p_bundle_key text, p_bundle_window_seconds integer, p_title text, p_body text, p_data jsonb, p_bounty_id text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_existing_id uuid;
BEGIN
  SELECT id INTO v_existing_id
  FROM public.notifications_outbox
  WHERE bundle_key = p_bundle_key
    AND status = 'pending'
    AND created_at > now() - make_interval(secs => p_bundle_window_seconds)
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
  ELSE
    INSERT INTO public.notifications_outbox
      (recipients, bundle_key, count, title, body, data, bounty_id, status, scheduled_at)
    VALUES
      (p_recipients, p_bundle_key, 1, p_title, p_body, p_data, p_bounty_id, 'pending', now());
  END IF;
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

UPDATE public.job_health_expectations
   SET probe_sql = $q$SELECT COALESCE(min(created_at), now()) FROM public.notifications_outbox
      WHERE status NOT IN ('sent', 'superseded') AND created_at > now() - interval '7 days'$q$,
       description = 'process-notification queue: stale if any row from the last 7 days is still unsent (p99 send latency is ~17s)'
 WHERE job_name = 'drain-notifications-outbox';

COMMIT;
