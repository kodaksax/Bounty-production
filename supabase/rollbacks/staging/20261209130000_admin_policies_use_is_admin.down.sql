-- Rollback for 20261209130000_admin_policies_use_is_admin.sql
-- Restores the JWT-claim-only expressions and the original {public} role
-- scoping exactly as captured from the live catalog on 2026-12-08.

BEGIN;

DO $$
DECLARE
  r     record;
  v_sql text;
  c_admin constant text := $e$(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text) = 'admin'::text)$e$;
  c_admin_coalesce constant text := $e$(COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = 'admin'::text)$e$;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      -- tbl, policy, roles, USING, WITH CHECK
      ('admin_warnings',               'Admins can manage warnings',                      'authenticated', c_admin, c_admin),
      ('blocked_users',                'blocked_users_delete_admin',                      'public', c_admin, NULL),
      ('blocked_users',                'blocked_users_select_admin',                      'public', c_admin, NULL),
      ('bounty_disputes',              'bounty_disputes_select_participant_or_admin',     'authenticated',
         $e$((COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = 'admin'::text) OR (EXISTS ( SELECT 1 FROM bounties b WHERE ((b.id = bounty_disputes.bounty_id) AND ((b.poster_id = ( SELECT auth.uid() AS uid)) OR (b.user_id = ( SELECT auth.uid() AS uid)) OR (b.accepted_by = ( SELECT auth.uid() AS uid)))))))$e$, NULL),
      ('bounty_disputes',              'bounty_disputes_update_admin',                    'authenticated', c_admin_coalesce, c_admin_coalesce),
      ('bounty_distribution_decisions','bounty_distribution_decisions_select_admin',      'authenticated', c_admin, NULL),
      ('bounty_events',                'bounty_events_select_admin',                      'public', c_admin, NULL),
      ('bounty_location_access_log',   'bounty_location_access_log_admin_read',           'authenticated',
         $e$(((( SELECT auth.jwt() AS jwt) -> 'app_metadata'::text) ->> 'role'::text) = 'admin'::text)$e$, NULL),
      ('bounty_moderation',            'bounty_moderation_select_admin',                  'public', c_admin, NULL),
      ('bounty_moderation_events',     'bounty_moderation_events_select_admin',           'public', c_admin, NULL),
      ('bounty_posting_checkouts',     'posting_checkouts_select_admin',                  'public', c_admin, NULL),
      ('dispute_audit_log',            'dispute_audit_log_insert_participant_or_admin',   'authenticated', NULL,
         $e$((COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = 'admin'::text) OR (EXISTS ( SELECT 1 FROM (bounty_disputes d JOIN bounties b ON ((b.id = d.bounty_id))) WHERE ((d.id = dispute_audit_log.dispute_id) AND (((( SELECT auth.uid() AS uid) = b.poster_id) OR (( SELECT auth.uid() AS uid) = b.user_id)) OR (( SELECT auth.uid() AS uid) = b.accepted_by))))))$e$),
      ('dispute_audit_log',            'dispute_audit_log_select_admin',                  'authenticated', c_admin_coalesce, NULL),
      ('job_health',                   'job_health_admin_read',                           'authenticated', c_admin, NULL),
      ('moderation_alert_thresholds',  'moderation_alert_thresholds_select_admin',        'public', c_admin, NULL),
      ('moderation_alerts',            'moderation_alerts_select_admin',                  'public', c_admin, NULL),
      ('moderation_signals',           'moderation_signals_select_admin',                 'public', c_admin, NULL),
      ('moderation_sweep_runs',        'moderation_sweep_runs_select_admin',              'public', c_admin, NULL),
      ('ops_alerts',                   'ops_alerts_admin_read',                           'authenticated', c_admin, NULL),
      ('posting_policy_config',        'posting_policy_config_admin_delete',              'authenticated', c_admin, NULL),
      ('posting_policy_config',        'posting_policy_config_admin_insert',              'authenticated', NULL, c_admin),
      ('posting_policy_config',        'posting_policy_config_admin_update',              'authenticated', c_admin, c_admin),
      ('ratings',                      'ratings_select_reputation',                       'public',
         $e$(fn_rating_counts_toward_reputation(verified_at, hidden_at, bounty_id, from_user_id, to_user_id) OR (from_user_id = ( SELECT auth.uid() AS uid)) OR (COALESCE(((( SELECT auth.jwt() AS jwt) -> 'app_metadata'::text) ->> 'role'::text), ''::text) = 'admin'::text))$e$, NULL),
      ('reports',                      'reports_select_admin',                            'public', c_admin, NULL),
      ('reports',                      'reports_update_admin',                            'public', c_admin, c_admin),
      ('trust_review_queue',           'trust_review_queue_select_admin',                 'authenticated',
         $e$(COALESCE(((( SELECT auth.jwt() AS jwt) -> 'app_metadata'::text) ->> 'role'::text), ''::text) = 'admin'::text)$e$, NULL)
    ) AS t(tbl, pol, roles, using_expr, check_expr)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = r.tbl AND policyname = r.pol) THEN
      RAISE NOTICE 'rollback: public.% policy "%" not present, skipping', r.tbl, r.pol;
      CONTINUE;
    END IF;
    v_sql := format('ALTER POLICY %I ON public.%I TO %s', r.pol, r.tbl, r.roles);
    IF r.using_expr IS NOT NULL THEN v_sql := v_sql || ' USING (' || r.using_expr || ')'; END IF;
    IF r.check_expr IS NOT NULL THEN v_sql := v_sql || ' WITH CHECK (' || r.check_expr || ')'; END IF;
    EXECUTE v_sql;
  END LOOP;
END;
$$;

DROP POLICY IF EXISTS ratings_select_reputation_anon ON public.ratings;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261209130000';

COMMIT;
