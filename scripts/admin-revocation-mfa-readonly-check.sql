-- Read-only catalog check for SEC-04 / SEC-05 / SEC-11 (admin revocation + MFA).
-- Safe on any environment: SELECTs against pg_catalog and two auth/config
-- counters, nothing else.
--
--   node scripts/lib/ro-query.js --env=production -f scripts/admin-revocation-mfa-readonly-check.sql
--   node scripts/lib/ro-query.js --env=staging    -f scripts/admin-revocation-mfa-readonly-check.sql
--
-- Every row should say ok = true. `info` rows are facts, not pass/fail.
-- (ro-query.js runs it inside BEGIN READ ONLY and always rolls back.)

with
policies_reading_claim as (
  select count(*) n,
         coalesce(string_agg(tablename || '.' || policyname, ', '), '') names
    from pg_policies
   where schemaname in ('public', 'storage')
     and (coalesce(qual, '') || coalesce(with_check, '')) ~ 'app_metadata'
),
functions_reading_claim as (
  select count(*) n,
         coalesce(string_agg(p.proname, ', '), '') names
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.prosrc ~ 'app_metadata'
     -- is_admin() is the one place the claim is read; the helper only builds the mfa_required hint.
     and p.proname not in ('is_admin', 'fn_caller_needs_admin_mfa')
),
escrow as (
  select p.proname,
         p.prosrc ~ 'public\.is_admin\(\)' calls_is_admin,
         p.prosrc ~ 'app_metadata' reads_claim
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and (p.proname, pg_get_function_identity_arguments(p.oid)) in (
           ('fn_close_dispute_hold', 'p_dispute_id integer, p_new_status text'),
           ('fn_refund_wallet_escrow_for_dispute', 'p_dispute_id integer'),
           ('fn_release_wallet_escrow_for_dispute', 'p_dispute_id integer'))
),
mixed_policy_anon as (
  select count(*) n from pg_policies
   where schemaname = 'public' and tablename = 'ratings' and policyname = 'ratings_select_reputation_anon' and roles = '{anon}'
),
public_roled_admin_policies as (
  -- admin-only policies must be TO authenticated: anon has no EXECUTE on is_admin()
  select count(*) n, coalesce(string_agg(tablename || '.' || policyname, ', '), '') names
    from pg_policies
   where schemaname = 'public'
     and (coalesce(qual, '') || coalesce(with_check, '')) ~ 'is_admin'
     and roles = '{public}'
),
isadmin as (
  select pg_get_functiondef(p.oid) def,
         has_function_privilege('anon', p.oid, 'EXECUTE') anon_x,
         has_function_privilege('authenticated', p.oid, 'EXECUTE') auth_x,
         p.prosecdef secdef,
         p.proconfig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'is_admin' and p.pronargs = 0
),
setter as (
  select has_function_privilege('anon', p.oid, 'EXECUTE') anon_x,
         has_function_privilege('authenticated', p.oid, 'EXECUTE') auth_x,
         has_function_privilege('service_role', p.oid, 'EXECUTE') svc_x
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'admin_set_require_aal2'
),
admin_rpcs_open_to_anon as (
  select count(*) n, coalesce(string_agg(p.proname, ', '), '') names
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname like 'admin\_%'
     and has_function_privilege('anon', p.oid, 'EXECUTE')
),
ungated_auth_admin_rpcs as (
  -- authenticated-executable admin_* functions that neither assert the role nor check is_admin().
  -- Expected: only the pure transition helper admin_bounty_status_transition_allowed (an IMMUTABLE lookup table,
  -- granted to authenticated on purpose in 20260904020000; admin_assert_role itself calls is_admin()).
  select count(*) n, coalesce(string_agg(p.proname, ', ' order by p.proname), '') names
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname like 'admin\_%'
     and has_function_privilege('authenticated', p.oid, 'EXECUTE')
     and p.prosrc !~ '(admin_assert_role|is_admin\(\))'
)
select * from (
  select 1 ord, 'no policy reads the admin claim directly' chk,
         (select n = 0 from policies_reading_claim) ok,
         (select n::text || coalesce(' ' || nullif(names, ''), '') from policies_reading_claim) detail
  union all
  select 2, 'no function (except is_admin + its hint helper) reads the admin claim',
         (select n = 0 from functions_reading_claim),
         (select n::text || coalesce(' ' || nullif(names, ''), '') from functions_reading_claim)
  union all
  select 3, 'dispute escrow functions call is_admin() and no longer read the claim',
         (select count(*) = 3 and bool_and(calls_is_admin and not reads_claim) from escrow),
         (select string_agg(proname || '=' || (calls_is_admin and not reads_claim)::text, ', ') from escrow)
  union all
  select 4, 'admin-only policies are scoped TO authenticated (none left on {public} with is_admin)',
         (select n = 0 from public_roled_admin_policies),
         (select n::text || coalesce(' ' || nullif(names, ''), '') from public_roled_admin_policies)
  union all
  select 5, 'ratings keeps an anon-only reputation policy',
         (select n = 1 from mixed_policy_anon), null
  union all
  select 6, 'is_admin(): SECURITY DEFINER, search_path pinned, no anon EXECUTE, authenticated EXECUTE',
         (select secdef and not anon_x and auth_x and proconfig::text ~ 'search_path' from isadmin), null
  union all
  select 7, 'is_admin() checks the live record, ban/delete state and aal2 flag',
         (select def ~ 'auth\.users' and def ~ 'banned_until' and def ~ 'deleted_at' and def ~ 'require_aal2' and def ~ 'aal2' from isadmin), null
  union all
  select 8, 'admin_security_config exists and is NOT readable by anon/authenticated',
         coalesce((select to_regclass('public.admin_security_config') is not null
                      and not has_table_privilege('anon', 'public.admin_security_config', 'SELECT')
                      and not has_table_privilege('authenticated', 'public.admin_security_config', 'SELECT')), false), null
  union all
  select 9, 'admin_set_require_aal2 is service_role only',
         coalesce((select svc_x and not anon_x and not auth_x from setter), false), null
  union all
  select 10, 'no admin_* function is executable by anon',
         (select n = 0 from admin_rpcs_open_to_anon),
         (select n::text || coalesce(' ' || nullif(names, ''), '') from admin_rpcs_open_to_anon)
  union all
  select 11, 'authenticated-executable admin_* without a role gate: only the pure transition helper',
         (select names = 'admin_bounty_status_transition_allowed' from ungated_auth_admin_rpcs),
         (select names from ungated_auth_admin_rpcs)
  -- facts
  union all
  select 20, 'info: require_aal2 flag (ships OFF; flip only after TOTP is enrolled)',
         true,
         case when to_regclass('public.admin_security_config') is null then 'table missing (migrations not applied)'
              else (select 'require_aal2=' || require_aal2::text from public.admin_security_config limit 1) end
  union all
  select 21, 'info: active admin accounts / with a verified MFA factor',
         true,
         (select count(*)::text || ' / ' ||
                 count(*) filter (where exists (select 1 from auth.mfa_factors f where f.user_id = u.id and f.status = 'verified'))::text
            from auth.users u
           where u.raw_app_meta_data ->> 'role' = 'admin' and u.deleted_at is null
             and (u.banned_until is null or u.banned_until <= now()))
  union all
  select 22, 'info: accounts carrying an app_metadata.roles array (ignored everywhere now)',
         true,
         (select count(*)::text from auth.users where raw_app_meta_data ? 'roles')
) t
order by ord;
