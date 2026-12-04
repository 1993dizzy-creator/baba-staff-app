-- BABA-LEGACY-CLEANUP-02D-3 read-only check (supporting file; the formal change is
-- supabase/migrations/20261204154632_legacy_drop_payroll_correct_contract_v1_v3.sql). SELECT only.
--
-- 1) Functions. Before apply expect 6 rows:
--      3 'drop' rows: present, 0 dependents, referenced_by only inside the drop set (v1 <- v2, v3),
--        no anon/authenticated/PUBLIC execute;
--      3 'keep' rows unchanged.
--    After apply expect only the 3 'keep' rows, with the same md5 as before.
--    Production md5(pg_get_functiondef) on 2026-12-04:
--      drop payroll_correct_latest_unused_contract_v1       ba7f0db911630d3d61dfea5d2d968869
--      drop payroll_correct_latest_unused_contract_v2       a211ccd38164fc0dddbbd2b9502738a2
--      drop payroll_correct_latest_unused_contract_v3       8410fb00af14f5cb99dc43d719084090
--      keep payroll_correct_latest_unused_contract_v4       19c8a9d36eaa4cdd67651a7c44454b5f
--      keep payroll_correct_latest_unused_contract_core_v2  1c05e3954c798b31dca1ce39aef93bfc
--      keep payroll_assert_actor_v2                         b00002ba3fa2947d79535d1ee3d5ee81
--    'referenced_by' for core_v2 must stay: v4.
select p.proname,
       case when p.proname ~ '^payroll_correct_latest_unused_contract_v[123]$' then 'drop' else 'keep' end as role,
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
  and p.proname in ('payroll_correct_latest_unused_contract_v1', 'payroll_correct_latest_unused_contract_v2',
                    'payroll_correct_latest_unused_contract_v3', 'payroll_correct_latest_unused_contract_v4',
                    'payroll_correct_latest_unused_contract_core_v2')
order by role, p.proname;

-- 2) External-call evidence (operating precondition).
--    PostgREST / SQL statements recorded by pg_stat_statements (global reset 2026-03-27 14:41 UTC).
--    Baseline on 2026-12-04: NO entries for payroll_correct_latest_unused_contract_v1, _v2, _v3, _v4 or _core_v2.
--    (v4 is the current app path and also has no entry, so absence here is weak evidence: entries can be evicted.)
--    Rerun before apply: any entry naming v1, v2 or v3 means something still calls a legacy RPC. In that case do not apply.
select (regexp_match(s.query, 'payroll_correct_latest_unused_contract_(?:v[1-4]|core_v2)\M'))[1] as rpc,
       pg_get_userbyid(s.userid) as role,
       s.calls,
       s.stats_since
from extensions.pg_stat_statements s
where s.query ~ 'payroll_correct_latest_unused_contract_(v[1-4]|core_v2)\M'
order by 1, s.stats_since;
