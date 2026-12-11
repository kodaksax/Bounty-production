-- SEC-04 (policies): admin RLS policies stop trusting the JWT claim alone.
--
-- Before: 25 policies on prod (26 on staging, which also has
-- posting_checkouts_select_admin) tested
--     auth.jwt() -> 'app_metadata' ->> 'role' = 'admin'
-- directly, so an admin whose role was revoked kept every one of these
-- permissions until their access token expired (up to an hour, longer with
-- refresh). public.is_admin() requires the live auth.users record to agree
-- (20261012120000), so switching to (SELECT public.is_admin()) makes
-- revocation take effect on the next query.
--
-- Verified against the live catalog on both projects on 2026-12-08 (pg_policy,
-- not just migration files). Every policy shared by prod and staging has an
-- identical expression on both (compared by md5).
--
-- Role scoping. 13 of these policies were granted to {public}. is_admin() has
-- no anon EXECUTE (deliberately, see 20261012120000), and EXECUTE on a
-- function in a policy is checked for the querying role, so an anon query
-- against any of them would raise "permission denied for function is_admin"
-- instead of returning no rows. They are admin-only, so they move to
-- TO authenticated; anon never matched them anyway.
--
-- ratings_select_reputation is the one mixed policy on {public}: public
-- reputation rows for everyone plus an admin branch. It is split so anon
-- keeps exactly its old access and only authenticated gains the is_admin()
-- branch.
--
-- ALTER POLICY swaps the expression atomically (no window with the policy
-- missing). Command (SELECT/INSERT/...) and permissive-ness are unchanged.
-- Policies absent on an environment are skipped with a NOTICE.
--
-- Rollback: supabase/rollbacks/staging/20261209130000_admin_policies_use_is_admin.down.sql

BEGIN;

DO $$
DECLARE
  r     record;
  v_sql text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      -- tbl, policy, USING expression, WITH CHECK expression (NULL = not applicable)
      ('admin_warnings',              'Admins can manage warnings',                      '(SELECT public.is_admin())', '(SELECT public.is_admin())'),
      ('blocked_users',               'blocked_users_delete_admin',                      '(SELECT public.is_admin())', NULL),
      ('blocked_users',               'blocked_users_select_admin',                      '(SELECT public.is_admin())', NULL),
      ('bounty_disputes',             'bounty_disputes_select_participant_or_admin',
         $q$((SELECT public.is_admin()) OR (EXISTS ( SELECT 1 FROM public.bounties b WHERE ((b.id = bounty_disputes.bounty_id) AND ((b.poster_id = ( SELECT auth.uid() AS uid)) OR (b.user_id = ( SELECT auth.uid() AS uid)) OR (b.accepted_by = ( SELECT auth.uid() AS uid)))))))$q$,
         NULL),
      ('bounty_disputes',             'bounty_disputes_update_admin',                    '(SELECT public.is_admin())', '(SELECT public.is_admin())'),
      ('bounty_distribution_decisions','bounty_distribution_decisions_select_admin',     '(SELECT public.is_admin())', NULL),
      ('bounty_events',               'bounty_events_select_admin',                      '(SELECT public.is_admin())', NULL),
      ('bounty_location_access_log',  'bounty_location_access_log_admin_read',           '(SELECT public.is_admin())', NULL),
      ('bounty_moderation',           'bounty_moderation_select_admin',                  '(SELECT public.is_admin())', NULL),
      ('bounty_moderation_events',    'bounty_moderation_events_select_admin',           '(SELECT public.is_admin())', NULL),
      ('bounty_posting_checkouts',    'posting_checkouts_select_admin',                  '(SELECT public.is_admin())', NULL),
      ('dispute_audit_log',           'dispute_audit_log_insert_participant_or_admin',
         NULL,
         $q$((SELECT public.is_admin()) OR (EXISTS ( SELECT 1 FROM (public.bounty_disputes d JOIN public.bounties b ON ((b.id = d.bounty_id))) WHERE ((d.id = dispute_audit_log.dispute_id) AND (((( SELECT auth.uid() AS uid) = b.poster_id) OR (( SELECT auth.uid() AS uid) = b.user_id)) OR (( SELECT auth.uid() AS uid) = b.accepted_by))))))$q$),
      ('dispute_audit_log',           'dispute_audit_log_select_admin',                  '(SELECT public.is_admin())', NULL),
      ('job_health',                  'job_health_admin_read',                           '(SELECT public.is_admin())', NULL),
      ('moderation_alert_thresholds', 'moderation_alert_thresholds_select_admin',        '(SELECT public.is_admin())', NULL),
      ('moderation_alerts',           'moderation_alerts_select_admin',                  '(SELECT public.is_admin())', NULL),
      ('moderation_signals',          'moderation_signals_select_admin',                 '(SELECT public.is_admin())', NULL),
      ('moderation_sweep_runs',       'moderation_sweep_runs_select_admin',              '(SELECT public.is_admin())', NULL),
      ('ops_alerts',                  'ops_alerts_admin_read',                           '(SELECT public.is_admin())', NULL),
      ('posting_policy_config',       'posting_policy_config_admin_delete',              '(SELECT public.is_admin())', NULL),
      ('posting_policy_config',       'posting_policy_config_admin_insert',              NULL,                         '(SELECT public.is_admin())'),
      ('posting_policy_config',       'posting_policy_config_admin_update',              '(SELECT public.is_admin())', '(SELECT public.is_admin())'),
      ('ratings',                     'ratings_select_reputation',
         $q$(public.fn_rating_counts_toward_reputation(verified_at, hidden_at, bounty_id, from_user_id, to_user_id) OR (from_user_id = ( SELECT auth.uid() AS uid)) OR (SELECT public.is_admin()))$q$,
         NULL),
      ('reports',                     'reports_select_admin',                            '(SELECT public.is_admin())', NULL),
      ('reports',                     'reports_update_admin',                            '(SELECT public.is_admin())', '(SELECT public.is_admin())'),
      ('trust_review_queue',          'trust_review_queue_select_admin',                 '(SELECT public.is_admin())', NULL)
    ) AS t(tbl, pol, using_expr, check_expr)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = 'public' AND tablename = r.tbl AND policyname = r.pol
    ) THEN
      RAISE NOTICE 'admin policies: public.% policy "%" not present, skipping', r.tbl, r.pol;
      CONTINUE;
    END IF;

    v_sql := format('ALTER POLICY %I ON public.%I TO authenticated', r.pol, r.tbl);
    IF r.using_expr IS NOT NULL THEN
      v_sql := v_sql || ' USING (' || r.using_expr || ')';
    END IF;
    IF r.check_expr IS NOT NULL THEN
      v_sql := v_sql || ' WITH CHECK (' || r.check_expr || ')';
    END IF;
    EXECUTE v_sql;
  END LOOP;
END;
$$;

-- ratings: anon keeps the old public-reputation access with no admin branch.
DROP POLICY IF EXISTS ratings_select_reputation_anon ON public.ratings;
CREATE POLICY ratings_select_reputation_anon ON public.ratings
  FOR SELECT TO anon
  USING (
    public.fn_rating_counts_toward_reputation(verified_at, hidden_at, bounty_id, from_user_id, to_user_id)
    OR (from_user_id = (SELECT auth.uid()))
  );

-- Guard: no policy may still read the admin claim from the JWT directly.
DO $$
DECLARE
  v_left text;
BEGIN
  SELECT string_agg(schemaname || '.' || tablename || ' :: ' || policyname, E'\n')
    INTO v_left
    FROM pg_policies
   WHERE schemaname IN ('public', 'storage')
     AND (COALESCE(qual, '') || COALESCE(with_check, '')) ~ 'app_metadata';
  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION E'admin policies still read the JWT claim directly:\n%', v_left;
  END IF;
END;
$$;

COMMIT;
