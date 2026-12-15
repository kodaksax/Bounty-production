-- PRODUCTION, READ-ONLY. Run after applying 20261211140000 / 140100 / 140200
-- (and, before them, #1121's 20261211130000 / 130100). SELECTs only: nothing
-- here writes. Every row should say ok = true.
--
-- The functions are SECURITY DEFINER and call admin_assert_role(), so as
-- postgres in the SQL editor they would refuse (no admin JWT). The checks
-- below read the catalog and the tables directly instead; the last block is
-- the same counts the user page shows, computed from the tables, to compare
-- with the page in the app for one real person.

-- 1. Objects exist, are SECURITY DEFINER, pin search_path, no anon EXECUTE.
SELECT p.proname,
       p.prosecdef AS security_definer,
       p.proconfig AS config,
       has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
       (p.prosecdef
        AND 'search_path=public, pg_temp' = ANY (COALESCE(p.proconfig, '{}'))
        AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
        AND (p.proname = 'fn_admin_notice_delivery'
             OR p.prosrc LIKE '%PERFORM public.admin_assert_role();%')
        AND (p.proname <> 'fn_admin_notice_delivery' OR NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
       ) AS ok
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace
   AND p.proname IN ('admin_user_overview', 'admin_people', 'fn_admin_notice_delivery')
 ORDER BY 1;
-- Expect 3 rows, all ok. fn_admin_notice_delivery: authenticated_execute = false.

-- 2. account_restored is allowed by both the table and the function.
SELECT 'notifications_type_check has account_restored' AS check,
       pg_get_constraintdef(c.oid) LIKE '%''account_restored''%' AS ok
  FROM pg_constraint c WHERE c.conname = 'notifications_type_check'
UNION ALL
SELECT 'send_system_notification allows account_restored',
       prosrc LIKE '%''account_restored''%'
  FROM pg_proc WHERE oid = 'public.send_system_notification(uuid,text,text,text,jsonb)'::regprocedure
UNION ALL
SELECT 'send_system_notification still allows admin_nudge (#1121 not undone)',
       prosrc LIKE '%''admin_nudge''%'
  FROM pg_proc WHERE oid = 'public.send_system_notification(uuid,text,text,text,jsonb)'::regprocedure;

-- 3. Ledger rows (the catalog above is the truth; this shows whether they were recorded).
SELECT version, name FROM supabase_migrations.schema_migrations
 WHERE version IN ('20261211140000', '20261211140100', '20261211140200') ORDER BY 1;

-- 4. What the People list will show by default (external = not internal, not deleted).
SELECT count(*) FILTER (WHERE deleted_at IS NULL AND NOT COALESCE(is_internal, false)) AS external,
       count(*) FILTER (WHERE deleted_at IS NULL AND COALESCE(is_internal, false)) AS internal,
       count(*) FILTER (WHERE deleted_at IS NOT NULL) AS deleted,
       count(*) FILTER (WHERE deleted_at IS NULL AND NOT COALESCE(is_internal, false)
                          AND last_session_at > now() - interval '30 days') AS external_active_30d
  FROM public.profiles;

-- 5. Warnings that reached nobody (expect all 12 from before PR #1104 to be
--    "not sent" on the user page: no account_warning notice exists for them).
SELECT count(*) AS warnings,
       count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM public.notifications n
          WHERE n.user_id = w.user_id AND n.type = 'account_warning'
            AND (n.data ->> 'warningId' = w.id::text
                 OR (n.data ->> 'warningId' IS NULL
                     AND n.created_at >= w.created_at AND n.created_at < w.created_at + interval '10 minutes')))) AS with_a_notice
  FROM public.admin_warnings w;

-- 6. For one person (replace the id), the numbers the user page should show.
--    Open /admin/user/<id> as an admin and compare.
WITH u AS (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS id)
SELECT
  (SELECT count(*) FROM public.bounties b, u WHERE b.poster_id = u.id OR (b.poster_id IS NULL AND b.user_id = u.id)) AS jobs_posted,
  (SELECT count(*) FROM public.bounty_requests r, u WHERE r.hunter_id = u.id) AS offers_made,
  (SELECT count(*) FROM public.bounties b, u WHERE b.accepted_by = u.id) AS hired,
  (SELECT count(*) FROM public.admin_warnings w, u WHERE w.user_id = u.id) AS warnings,
  (SELECT count(*) FROM public.blocked_users x, u WHERE x.blocked_id = u.id) AS blocked_by_others,
  (SELECT count(*) FROM public.blocked_users x, u WHERE x.blocker_id = u.id) AS they_blocked,
  (SELECT count(*) FROM public.reports r, u WHERE r.content_type = 'profile' AND r.content_id = u.id) AS reports_on_profile,
  (SELECT total_earned FROM public.admin_user_stats((SELECT ARRAY[id] FROM u))) AS earned;
