-- BABA-LEGACY-CLEANUP-02D-1 read-only check (supporting file; the formal change is
-- supabase/migrations/20261202174426_legacy_drop_partner_rpc_v1_v3.sql). SELECT only.
--
-- 1) Functions. Before apply expect 13 rows:
--      9 'drop' rows: present, 0 dependents, 0 references, no anon/authenticated/PUBLIC execute;
--      4 'keep' rows unchanged.
--    After apply expect only the 4 'keep' rows, with the same md5 as before.
--    Production md5 on 2026-12-03:
--      create_v4 a27e167b31fb68766e39a51cf343187d
--      update_v4 14e407703de8c31b8d29356db2781f66
--      review_supplier_alias_v4 db319cb42241ac23150303601aff61dd
--      archive_supplier_alias_v1 b28671db034f5fa2d563dd61bb6a15c7
select p.proname,
       case when p.proname ~ '_v[123]$' and p.proname !~ '^business_partner_archive' then 'drop' else 'keep' end as role,
       pg_get_function_identity_arguments(p.oid) as args,
       pg_get_userbyid(p.proowner) as owner,
       p.prosecdef as security_definer,
       p.proconfig,
       p.proacl::text as acl,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_exec,
       has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role_exec,
       md5(pg_get_functiondef(p.oid)) as definition_md5,
       (select count(*) from pg_depend d where d.refclassid = 'pg_proc'::regclass and d.refobjid = p.oid) as dependents,
       (select count(*) from pg_proc q join pg_namespace qn on qn.oid = q.pronamespace
         where qn.nspname not in ('pg_catalog', 'information_schema') and q.oid <> p.oid
           and q.prosrc ~ ('\m' || p.proname || '\M')) as referencing_functions
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('business_partner_create_v1', 'business_partner_create_v2', 'business_partner_create_v3', 'business_partner_create_v4',
                    'business_partner_update_v1', 'business_partner_update_v2', 'business_partner_update_v3', 'business_partner_update_v4',
                    'business_partner_review_supplier_alias_v1', 'business_partner_review_supplier_alias_v2',
                    'business_partner_review_supplier_alias_v3', 'business_partner_review_supplier_alias_v4',
                    'business_partner_archive_supplier_alias_v1')
order by role, p.proname;

-- 2) External-call evidence (operating precondition).
--    PostgREST RPC statements recorded by pg_stat_statements since 2026-03-27.
--    Baseline on 2026-12-03 (calls per statement entry):
--      review_supplier_alias_v1 = 3 (entry since 2026-08-23 08:47 UTC)
--      review_supplier_alias_v3 = 10 (entry since 2026-08-23 16:02 UTC)
--      update_v3 = 5 (entry since 2026-08-23 16:03 UTC)
--      no entries for create_v1..v3, update_v1/v2 or review_supplier_alias_v2.
--    Rerun before apply: any count above the baseline, or any new entry, means something still calls a
--    legacy RPC. In that case do not apply.
select (regexp_match(s.query, 'business_partner_(?:create|update|review_supplier_alias)_v[123]'))[1] as legacy_rpc,
       pg_get_userbyid(s.userid) as role,
       s.calls,
       s.stats_since
from extensions.pg_stat_statements s
where s.query ~ 'business_partner_(create|update|review_supplier_alias)_v[123]'
  and s.query ~ 'pgrst_call|pgrst_source'
order by 1, s.stats_since;
