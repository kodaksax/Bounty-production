-- READ-ONLY. Production check for the Support inbox and recorded decisions
-- (20261211150000..150700). SELECTs only: safe to run on prod at any time.
--
-- Run it twice:
--   BEFORE applying: part A must show every "ok" true. If a md5 is false,
--     the live body differs from the one the migration was built from:
--     stop and rebuild that migration from the live body.
--   AFTER applying: part B must show every "ok" true; part C is the
--     "done means observed" query to re-run after the first real use.

-- ── A. Before: dependencies and the bodies being redefined ────────────────
SELECT 'A1 #1119-#1122 applied (attention_snoozed, admin_nudge_sent, account_restored)' AS check_name,
       (pg_get_constraintdef(c.oid) ~ 'attention_snoozed' AND pg_get_constraintdef(c.oid) ~ 'admin_nudge_sent') AS ok
  FROM pg_constraint c WHERE c.conname = 'admin_action_log_action_type_check'
UNION ALL
SELECT 'A2 notifications_type_check has account_restored (140200)',
       pg_get_constraintdef(oid) ~ 'account_restored'
  FROM pg_constraint WHERE conname = 'notifications_type_check'
UNION ALL
SELECT 'A3 send_system_notification = 140200 body (or already 150100)',
       md5(replace(prosrc, chr(13), '')) IN ('429c29564a25f42e23a825914b9bb47e')
       OR prosrc ~ 'support_case_reply'
  FROM pg_proc WHERE oid = 'public.send_system_notification(uuid,text,text,text,jsonb)'::regprocedure
UNION ALL
SELECT 'A4 admin_user_overview = 140000 body (or already 150600)',
       md5(replace(prosrc, chr(13), '')) = '515b0f9c51769adfa34caab2674689da' OR prosrc ~ 'revoked_by_name'
  FROM pg_proc WHERE oid = 'public.admin_user_overview(uuid)'::regprocedure
UNION ALL
SELECT 'A5 admin_update_moderation_threshold body as built from',
       md5(replace(prosrc, chr(13), '')) = 'ef6e9af426477124aa1d525fdb2d2409' OR prosrc ~ 'threshold_changed'
  FROM pg_proc WHERE proname = 'admin_update_moderation_threshold'
UNION ALL
SELECT 'A6 admin_update_trust_review_item body as built from',
       md5(replace(prosrc, chr(13), '')) = '589006a756449f068097bbc45de030f4' OR prosrc ~ 'trust_review_updated'
  FROM pg_proc WHERE proname = 'admin_update_trust_review_item'
UNION ALL
SELECT 'A7 admin_approve_bounty_cancellation = #1120 body (2b726bd0...; prod was 6f91e064... on 12-11 = #1120 not applied yet)',
       md5(replace(prosrc, chr(13), '')) = '2b726bd0d4463ac04e6d11001263a1af' OR prosrc ~ 'cancellation_approved'
  FROM pg_proc WHERE proname = 'admin_approve_bounty_cancellation'
UNION ALL
SELECT 'A8 admin_needs_attention present (#1119, Today count)',
       to_regprocedure('public.admin_needs_attention(text)') IS NOT NULL
UNION ALL
SELECT 'A9 admin_set_bounty_status unchanged by this work (still raises 55000)',
       (SELECT bool_and(prosrc ~ '55000') FROM pg_proc WHERE proname = 'admin_set_bounty_status');

-- ── B. After: what the migrations must have left behind ───────────────────
WITH fns(name) AS (VALUES
  ('admin_support_cases'), ('admin_support_case_notes'), ('admin_assign_support_case'),
  ('admin_add_support_case_note'), ('admin_reply_support_case'), ('admin_resolve_support_case'),
  ('admin_support_feedback'), ('admin_decide_report'), ('admin_remove_block'), ('admin_revoke_warning'),
  ('admin_update_moderation_threshold'), ('admin_update_trust_review_item'), ('admin_approve_bounty_cancellation'))
SELECT 'B1 ' || f.name || ': exists, SECURITY DEFINER, search_path pinned, gate first, no anon' AS check_name,
       p.oid IS NOT NULL AND p.prosecdef
       AND array_to_string(p.proconfig, ',') ~ 'search_path=public, pg_temp'
       AND btrim(split_part(split_part(p.prosrc, 'BEGIN', 2), ';', 1), E' \n\r\t') = 'PERFORM public.admin_assert_role()'
       AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
       AND has_function_privilege('authenticated', p.oid, 'EXECUTE') AS ok
  FROM fns f LEFT JOIN pg_proc p ON p.proname = f.name AND p.pronamespace = 'public'::regnamespace
UNION ALL
SELECT 'B2 admin_action_log CHECK has the 10 new types',
       (SELECT count(*) = 10 FROM unnest(ARRAY['support_case_assigned', 'support_case_note', 'support_case_replied',
          'support_case_resolved', 'report_decision', 'block_removed', 'warning_revoked', 'threshold_changed',
          'trust_review_updated', 'cancellation_approved']) t
         WHERE pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'admin_action_log_action_type_check')) ~ t)
UNION ALL
SELECT 'B3 support_case_reply allowed (constraint + function)',
       pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'notifications_type_check')) ~ 'support_case_reply'
       AND (SELECT prosrc ~ 'support_case_reply' FROM pg_proc WHERE oid = 'public.send_system_notification(uuid,text,text,text,jsonb)'::regprocedure)
UNION ALL
SELECT 'B4 columns: support_cases.assigned_to, reports.reviewed_by, admin_warnings.revoked_*',
       (SELECT count(*) = 5 FROM information_schema.columns WHERE table_schema = 'public'
         AND (table_name, column_name) IN (('support_cases', 'assigned_to'), ('reports', 'reviewed_by'),
             ('admin_warnings', 'revoked_at'), ('admin_warnings', 'revoked_by'), ('admin_warnings', 'revoke_reason')))
UNION ALL
SELECT 'B5 support_case_notes: RLS on, no client grants',
       (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.support_case_notes'::regclass)
       AND NOT has_table_privilege('authenticated', 'public.support_case_notes', 'SELECT')
       AND NOT has_table_privilege('anon', 'public.support_case_notes', 'SELECT')
UNION ALL
SELECT 'B6 triggers: notes append-only, reports guard, warnings append-only',
       (SELECT count(*) = 5 FROM pg_trigger WHERE NOT tgisinternal AND tgname IN
         ('trg_support_case_notes_append_only', 'trg_support_case_notes_no_truncate', 'trg_reports_guard_decision',
          'trg_admin_warnings_append_only', 'trg_admin_warnings_no_truncate'))
UNION ALL
SELECT 'B7 direct admin paths gone: reports_update_admin, blocked_users_delete_admin, "Admins can manage warnings"',
       NOT EXISTS (SELECT 1 FROM pg_policies WHERE (tablename, policyname) IN
         (('reports', 'reports_update_admin'), ('blocked_users', 'blocked_users_delete_admin'),
          ('admin_warnings', 'Admins can manage warnings')))
UNION ALL
SELECT 'B8 admin_warnings grants: anon none, authenticated SELECT+INSERT only',
       NOT has_table_privilege('anon', 'public.admin_warnings', 'SELECT')
       AND NOT has_table_privilege('authenticated', 'public.admin_warnings', 'UPDATE')
       AND NOT has_table_privilege('authenticated', 'public.admin_warnings', 'DELETE')
       AND has_table_privilege('authenticated', 'public.admin_warnings', 'INSERT')
UNION ALL
SELECT 'B9 (PROD ONLY; false on staging, which has no real cases) existing rows untouched: 9 support cases (8 open geocode + 1 email_reply), 6 decided reports, 12 warnings unrevoked',
       (SELECT count(*) FROM public.support_cases) >= 9
       AND (SELECT count(*) FROM public.reports WHERE status <> 'pending') >= 6
       AND (SELECT count(*) FROM public.admin_warnings WHERE revoked_at IS NOT NULL) = 0
UNION ALL
SELECT 'B10 ledger rows for 150000..150700',
       (SELECT count(*) = 8 FROM supabase_migrations.schema_migrations WHERE version BETWEEN '20261211150000' AND '20261211150799');

-- ── C. Done means observed: re-run after the first real use ───────────────
SELECT action_type, count(*) AS rows, max(created_at) AS last_at
  FROM public.admin_action_log
 WHERE action_type IN ('support_case_assigned', 'support_case_note', 'support_case_replied', 'support_case_resolved',
                       'report_decision', 'block_removed', 'warning_revoked', 'threshold_changed',
                       'trust_review_updated', 'cancellation_approved')
 GROUP BY action_type ORDER BY action_type;
SELECT count(*) FILTER (WHERE status = 'resolved') AS resolved_cases,
       count(*) FILTER (WHERE status = 'resolved' AND resolved_by IS NOT NULL) AS resolved_with_admin
  FROM public.support_cases;
SELECT count(*) FILTER (WHERE reviewed_by IS NOT NULL) AS reports_with_reviewer FROM public.reports;
