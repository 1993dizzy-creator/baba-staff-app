-- BABA-LEGACY-CLEANUP-02E-DB-FINAL: retire superseded payroll writers.
-- Before Production execution, GPT verifies external/manual consumers and current evidence.
-- Execution requires separate Owner approval. Recovery: docs/sql/legacy-cleanup-02e-payroll-rpc-restore.sql.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local search_path = pg_catalog, public;

do $retire$
declare
  target record;
  target_oid oid;
  target_oids oid[] := '{}';
  keep_signature text;
  caller text;
  other_functions text;
begin
  foreach keep_signature in array array[
    'public.payroll_assert_actor_v2(bigint)',
    'public.payroll_correct_latest_unused_contract_core_v2(bigint, bigint, bigint, bigint, date, text, text, numeric, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text, text)',
    'public.payroll_correct_latest_unused_contract_v4(bigint, bigint, bigint, bigint, date, text, numeric, numeric, numeric, date, bigint, text, text)',
    'public.payroll_create_contract_version_v2(bigint, text, text, numeric, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text)',
    'public.payroll_create_contract_version_v3(bigint, text, text, numeric, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text)',
    'public.payroll_create_contract_version_v6(bigint, text, numeric, numeric, numeric, date, bigint, text)',
    'public.payroll_link_first_month_contract_v1(bigint, numeric, numeric, numeric, date, bigint)'
  ] loop
    if to_regprocedure(keep_signature) is null then
      raise exception 'LC02E_KEEP_MISSING: %', keep_signature;
    end if;
  end loop;

  for target in select * from (values
      ('public.payroll_create_contract_version_v5(bigint, text, numeric, numeric, numeric, date, bigint, text)', '941c8ac7acaf2ea21b3126adb5b39d2d', '94a9b514f742058151ea2419955dd2a7'),
      ('public.payroll_create_contract_version_v1(bigint, text, text, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text)', '83b0d8cc90123d6aa2abce0f096bcdf9', 'd41d8cd98f00b204e9800998ecf8427e')
  ) as t(signature, definition_md5, comment_md5) loop
    target_oid := to_regprocedure(target.signature);
    if target_oid is null then
      raise exception 'LC02E_TARGET_MISSING: %', target.signature;
    end if;
    if not exists (
      select 1 from pg_proc p where p.oid = target_oid
        and p.prokind = 'f' and md5(pg_get_functiondef(p.oid)) = target.definition_md5
        and md5(coalesce(obj_description(p.oid,'pg_proc'),'')) = target.comment_md5
        and p.proowner = 'postgres'::regrole
        and p.proacl @> '{postgres=X/postgres,service_role=X/postgres}'::aclitem[]
        and p.proacl <@ '{postgres=X/postgres,service_role=X/postgres}'::aclitem[]
        and not has_function_privilege('anon', p.oid, 'EXECUTE')
        and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
    ) then
      raise exception 'LC02E_TARGET_METADATA_CHANGED: %', target.signature;
    end if;
    if exists (select 1 from pg_depend where refclassid = 'pg_proc'::regclass and refobjid = target_oid)
       or exists (select 1 from pg_depend where classid = 'pg_proc'::regclass and objid = target_oid and deptype = 'e') then
      raise exception 'LC02E_TARGET_DEPENDENCY: %', target.signature;
    end if;
    target_oids := array_append(target_oids, target_oid);
  end loop;

  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace
    and proname in ('payroll_create_contract_version_v5', 'payroll_create_contract_version_v1') and oid <> all(target_oids)) then
    raise exception 'LC02E_UNEXPECTED_OVERLOAD';
  end if;

  select p.oid::regprocedure::text into caller
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname not in ('pg_catalog','information_schema') and p.oid <> all(target_oids)
    and p.prosrc ~* '\m(payroll_create_contract_version_v5|payroll_create_contract_version_v1)\M'
  limit 1;
  if caller is not null then
    raise exception 'LC02E_TARGET_REFERENCED: %', caller;
  end if;

  other_functions := (select md5(string_agg(md5(jsonb_build_array(p.oid, pg_get_functiondef(p.oid),
      p.proowner, p.proacl::text, obj_description(p.oid,'pg_proc'))::text), '' order by p.oid))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p') and p.oid <> all(target_oids));

  drop function public.payroll_create_contract_version_v5(bigint, text, numeric, numeric, numeric, date, bigint, text) restrict;
  drop function public.payroll_create_contract_version_v1(bigint, text, text, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text) restrict;

  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace
    and proname in ('payroll_create_contract_version_v5', 'payroll_create_contract_version_v1')) then
    raise exception 'LC02E_POST_TARGET_PRESENT';
  end if;
  if (select md5(string_agg(md5(jsonb_build_array(p.oid, pg_get_functiondef(p.oid),
      p.proowner, p.proacl::text, obj_description(p.oid,'pg_proc'))::text), '' order by p.oid))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p')) is distinct from other_functions then
    raise exception 'LC02E_POST_OTHER_FUNCTIONS_CHANGED';
  end if;
end
$retire$;

notify pgrst, 'reload schema';
commit;
