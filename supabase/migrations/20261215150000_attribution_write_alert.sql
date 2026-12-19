-- Daily alert for silent attribution breakage (audit ticket 4).
--
-- Why: from 2026-09-09 to 2026-10-21 no marketing_attribution row was written
-- and nothing said so. The app never shows an attribution failure, by design,
-- so the only signal is the missing rows.
--
-- What this adds: one check in the existing ops-alert system, no new mechanism.
--   fn_attribution_write_check(day): external signups on that UTC day and how
--     many of them have a marketing_attribution row. failing = at least one
--     signup and zero rows.
--   job_health_expectations 'attribution-writes-daily': fn_check_job_health()
--     (cron job-health-check-5min) reads it, opens the ops alert and pages the
--     admin_recipients list by push and email.
--
-- Daily, although the checker runs every 5 minutes: the check looks at the last
-- finished UTC day and moves to the next one at 06:00 UTC. The six hours give
-- someone who signed up just before midnight time to reach a signed-in session,
-- which is when the row is written. While every day is bad there is one page and
-- then a reminder each 24h. After a good day, or one with no signups, the alert
-- clears and later closes itself; a new bad day within 7 days reopens it.
--
-- Rows are matched by user, not by attributed_at: a row written after midnight
-- still counts for the day the person signed up.
--
-- Known false alarm: an account created by website guest checkout has no row
-- until that person signs in. They still count as signups, and the alert text
-- says how many there were, so a day made only of them is easy to recognise.
--
-- Read-only on attribution: it never writes or changes a marketing_attribution
-- row, and nothing in sign-in, onboarding or payments calls it.
--
-- Needs 20261021230000_admin_alert_routing.sql (detail_sql).
-- Down: supabase/rollbacks/{staging,production}/20261215150000_attribution_write_alert.down.sql

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_attribution_write_check(p_day date DEFAULT NULL)
RETURNS TABLE (
  day                    date,
  signups                bigint,
  attribution_rows       bigint,
  guest_checkout_signups bigint,
  failing                boolean
)
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH d AS (
    SELECT COALESCE(p_day, ((now() - interval '6 hours') AT TIME ZONE 'UTC')::date - 1) AS day
  ), c AS (
    SELECT count(p.id)      AS signups,
           count(a.user_id) AS attribution_rows,
           -- Set by the Stripe webhook when it creates the account.
           count(p.id) FILTER (WHERE u.raw_user_meta_data ->> 'source' = 'bounty_checkout_web')
                            AS guest_checkout_signups
      FROM d
      JOIN public.profiles p
        ON p.created_at >= (d.day::timestamp AT TIME ZONE 'UTC')
       AND p.created_at <  ((d.day + 1)::timestamp AT TIME ZONE 'UTC')
       AND NOT COALESCE(p.is_internal, false)
      LEFT JOIN public.marketing_attribution a ON a.user_id = p.id
      LEFT JOIN auth.users u ON u.id = p.id
  )
  SELECT d.day, c.signups, c.attribution_rows, c.guest_checkout_signups,
         c.signups > 0 AND c.attribution_rows = 0
    FROM d CROSS JOIN c;
$function$;

COMMENT ON FUNCTION public.fn_attribution_write_check(date) IS
  'External signups on one UTC day and how many have a marketing_attribution row. failing = signups but no rows. No argument: the last finished day, moving on at 06:00 UTC.';

-- The checker is SECURITY DEFINER and runs this as the owner. Nobody else needs it.
REVOKE ALL ON FUNCTION public.fn_attribution_write_check(date) FROM PUBLIC, anon, authenticated;

-- Same shape as 'cron-run-failures': the probe returns now() while healthy and
-- an old timestamp (the start of the bad day) while failing.
INSERT INTO public.job_health_expectations (job_name, max_silence, probe_sql, detail_sql, description)
VALUES (
  'attribution-writes-daily',
  interval '1 second',
  $q$SELECT CASE WHEN failing THEN day::timestamp AT TIME ZONE 'UTC' ELSE now() END
      FROM public.fn_attribution_write_check()$q$,
  $q$SELECT jsonb_build_object(
        'headline', format('%s external signup(s) on %s (UTC), 0 marketing_attribution rows.', signups, day)
          || CASE
               WHEN guest_checkout_signups = 0 THEN ''
               WHEN guest_checkout_signups = signups THEN
                 ' All came from website guest checkout, which writes no row until the person signs in, so this is probably not an outage.'
               ELSE format(' %s came from website guest checkout, which writes no row until the person signs in.', guest_checkout_signups)
             END
          || CASE WHEN guest_checkout_signups < signups
               THEN ' Check the marketing-attribute function logs.' ELSE '' END,
        'day', day, 'signups', signups, 'attribution_rows', attribution_rows,
        'guest_checkout_signups', guest_checkout_signups)
      FROM public.fn_attribution_write_check()$q$,
  'attribution writer: a finished UTC day with external signups must have at least one marketing_attribution row (docs/MARKETING_ATTRIBUTION.md, "Silent breakage alert")'
)
ON CONFLICT (job_name) DO UPDATE
  SET max_silence = EXCLUDED.max_silence,
      probe_sql   = EXCLUDED.probe_sql,
      detail_sql  = EXCLUDED.detail_sql,
      description = EXCLUDED.description;

COMMIT;
