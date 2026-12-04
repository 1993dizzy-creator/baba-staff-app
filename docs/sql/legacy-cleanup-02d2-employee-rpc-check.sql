-- BABA-LEGACY-CLEANUP-02D-2 read-only check (supporting file; the formal change is
-- supabase/migrations/20261204144951_legacy_drop_employee_rpc_v5_v3_v9.sql). SELECT only.
--
-- 1) Functions. Before apply expect 11 rows:
--      4 'drop' rows: present, 0 dependents, 0 references, no anon/authenticated/PUBLIC execute;
--      7 'keep' rows unchanged.
--    After apply expect only the 7 'keep' rows, with the same md5 as before.
--    Production md5(pg_get_functiondef) on 2026-12-04:
--      drop employee_create_with_schedule_v5        b494c72533b7980ed3ab6ae6e0e07e61
--      drop employee_rehire_with_level_policy_v3    72a028fdfa1e0f7dbe7d686edf7cec33
--      drop employee_update_profile_and_level_v9    d47d0dcfca539a0ded6aff34a4bc88b9
--      drop employee_update_level_policy_v1         bcb606ff44ca6ef0b10b99599b258395
--      keep employee_create_with_schedule_v6        57bc2a6c74eea28a1f81abfb020d94f4
--      keep employee_create_with_proration_v1       387bc05253325d25da25526363e4f5cc
--      keep employee_rehire_with_level_policy_v4    b0d8049bf9a3ba8bb108520ef0652191
--      keep employee_update_profile_and_level_v10   ee97c2ce680975969e6f7d4d0238f788
--      keep employee_update_profile_and_level_v11   2b23968b1a488706d9ca741b7eb9aafb
--      keep employee_create_work_schedule_version_v1 7f5b9f06632412929d7eaef86d63409e
--      keep employee_level_hire_month_base          34df707f7439d922b1502bc4eee163b1
--    'referenced_by' for keep rows must stay: v10 <- v11, v6 <- proration_v1,
--    hire_month_base <- v6, rehire v4, v10, v11.
select p.proname,
       case when p.proname in ('employee_create_with_schedule_v5', 'employee_rehire_with_level_policy_v3',
                               'employee_update_profile_and_level_v9', 'employee_update_level_policy_v1') then 'drop' else 'keep' end as role,
       pg_get_function_identity_arguments(p.oid) as args,
       pg_get_userbyid(p.proowner) as owner,
       p.prosecdef as security_definer,
       p.proconfig,
       p.proacl::text as acl,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_exec,
       has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role_exec,
       md5(pg_get_functiondef(p.oid)) as definition_md5,
       md5(obj_description(p.oid, 'pg_proc')) as comment_md5,
       (select count(*) from pg_depend d where d.refclassid = 'pg_proc'::regclass and d.refobjid = p.oid) as dependents,
       (select string_agg(qn.nspname || '.' || q.proname, ', ' order by q.proname)
          from pg_proc q join pg_namespace qn on qn.oid = q.pronamespace
         where qn.nspname not in ('pg_catalog', 'information_schema') and q.oid <> p.oid
           and q.prosrc ~ ('\m' || p.proname || '\M')) as referenced_by
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('employee_create_with_schedule_v5', 'employee_rehire_with_level_policy_v3',
                    'employee_update_profile_and_level_v9', 'employee_update_level_policy_v1',
                    'employee_create_with_schedule_v6', 'employee_create_with_proration_v1',
                    'employee_rehire_with_level_policy_v4', 'employee_update_profile_and_level_v10',
                    'employee_update_profile_and_level_v11', 'employee_create_work_schedule_version_v1',
                    'employee_level_hire_month_base')
order by role, p.proname;

-- 2) External-call evidence (operating precondition).
--    PostgREST RPC statements recorded by pg_stat_statements (global reset 2026-03-27 14:41 UTC).
--    Baseline on 2026-12-04 (calls per statement entry, role service_role):
--      employee_create_with_schedule_v5     = 6  (entry since 2026-08-06 14:45 UTC)
--      employee_update_profile_and_level_v9 = 20 (entry since 2026-08-06 14:48 UTC)
--      no entries for employee_rehire_with_level_policy_v3 or employee_update_level_policy_v1.
--    Rerun before apply: any count above the baseline, or any new entry, means something still calls a
--    legacy RPC (old Production deployments that call v5 / v3 / v9 are still READY). In that case do not apply.
select (regexp_match(s.query, 'employee_(?:create_with_schedule_v5|rehire_with_level_policy_v3|update_profile_and_level_v9|update_level_policy_v1)\M'))[1] as legacy_rpc,
       pg_get_userbyid(s.userid) as role,
       s.calls,
       s.stats_since
from extensions.pg_stat_statements s
where s.query ~ 'employee_(create_with_schedule_v5|rehire_with_level_policy_v3|update_profile_and_level_v9|update_level_policy_v1)\M'
order by 1, s.stats_since;
