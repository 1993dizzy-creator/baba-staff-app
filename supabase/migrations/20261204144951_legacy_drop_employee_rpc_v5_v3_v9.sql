-- BABA-LEGACY-CLEANUP-02D-2: drop 4 legacy employee-management RPCs.
-- NOT APPLIED. Production apply is a separate step, done by GPT after its review and the Owner's approval,
-- and only once the operating preconditions in the 02D-2 report are met. Old Production deployments that
-- still call v5 / rehire v3 / v9 exist, so their call evidence must be settled first.
-- 02C (20261202165848) and 02D-1 (20261202174426), both not applied, are independent of this file.
--
-- Drops ONLY (exact production signatures):
--   employee_create_with_schedule_v5(jsonb, boolean, text, bigint, text)
--   employee_rehire_with_level_policy_v3(bigint, date, boolean, text, bigint, text, smallint)
--   employee_update_profile_and_level_v9(bigint, jsonb, boolean, date, text, date, text, bigint, text)
--   employee_update_level_policy_v1(bigint, boolean, date, bigint, text, text, smallint, smallint)
-- Keeps employee_create_with_schedule_v6, employee_create_with_proration_v1 (-> v6),
-- employee_rehire_with_level_policy_v4, employee_update_profile_and_level_v10 and _v11 (-> v10),
-- employee_create_work_schedule_version_v1, employee_level_hire_month_base and every other function, table and row.
-- The app calls create v6 / proration_v1, rehire v4 and update v11 since 35f56408 + d8d18141 (2026-11-10);
-- update_level_policy_v1 has had no caller since 2fa33ea7 (2026-07-29).
--
-- DROP FUNCTION ... RESTRICT, no CASCADE, no table DDL, no DML. One transaction with bounded lock and
-- statement waits: any failed check rolls back every drop (no partial removal).
-- Preflight aborts the whole migration with LC02D2_* if any of these fail:
--   * all 4 targets exist with these exact signatures;
--   * each target has no catalog dependents (pg_depend: views, triggers, policies, defaults);
--   * no target belongs to an extension;
--   * no target is executable by PUBLIC, anon or authenticated;
--   * no other function body in any non-system schema names a target;
--   * the kept RPCs exist, and v11 still calls v10 and proration_v1 still calls v6.
-- Postflight (same transaction):
--   * the 4 targets are gone;
--   * every other public function is unchanged: definition md5, owner and ACL;
--   * the 6 kept entry RPCs are still executable by service_role only.
--
-- Restore: docs/sql/legacy-cleanup-02d2-employee-rpc-restore.sql recreates the 4 functions exactly as
-- production had them on 2026-12-04 (md5 of pg_get_functiondef, owner, SECURITY DEFINER, search_path,
-- ACL and comments all verified inside the restore).
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
declare
  v_target record;
  v_oid oid;
  v_bad text;
  v_targets oid[] := '{}';
  v_sig text;
begin
  for v_target in
    select * from (values
      ('employee_create_with_schedule_v5',     'public.employee_create_with_schedule_v5(jsonb, boolean, text, bigint, text)'),
      ('employee_rehire_with_level_policy_v3', 'public.employee_rehire_with_level_policy_v3(bigint, date, boolean, text, bigint, text, smallint)'),
      ('employee_update_profile_and_level_v9', 'public.employee_update_profile_and_level_v9(bigint, jsonb, boolean, date, text, date, text, bigint, text)'),
      ('employee_update_level_policy_v1',      'public.employee_update_level_policy_v1(bigint, boolean, date, bigint, text, text, smallint, smallint)')
    ) as t(name, signature)
  loop
    v_oid := to_regprocedure(v_target.signature);
    if v_oid is null then raise exception 'LC02D2_TARGET_MISSING: %', v_target.signature; end if;
    v_bad := case
      when exists (select 1 from pg_depend d where d.refclassid = 'pg_proc'::regclass and d.refobjid = v_oid) then 'dependent_object'
      when exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = v_oid and d.deptype = 'e') then 'extension_member'
      when exists (select 1 from aclexplode((select proacl from pg_proc where oid = v_oid)) x where x.grantee = 0)
        or (select proacl from pg_proc where oid = v_oid) is null then 'public_execute'
      when has_function_privilege('anon', v_oid, 'EXECUTE') then 'anon_execute'
      when has_function_privilege('authenticated', v_oid, 'EXECUTE') then 'authenticated_execute'
      else null end;
    if v_bad is not null then raise exception 'LC02D2_TARGET_NOT_REMOVABLE: % (%)', v_target.name, v_bad; end if;
    v_targets := v_targets || v_oid;
  end loop;

  -- No other function body (any non-system schema) may still name a target.
  select string_agg(n.nspname || '.' || p.proname || ' -> ' || m[1], ', ') into v_bad
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join lateral regexp_matches(p.prosrc,
    '\m(employee_(?:create_with_schedule_v5|rehire_with_level_policy_v3|update_profile_and_level_v9|update_level_policy_v1))\M', 'g') m
  where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
    and p.oid <> all (v_targets);
  if v_bad is not null then raise exception 'LC02D2_TARGET_REFERENCED: %', v_bad; end if;

  -- Current entries and their internal chains stay.
  foreach v_sig in array array[
    'public.employee_create_with_schedule_v6(jsonb, boolean, text, date, boolean, text, bigint, text)',
    'public.employee_create_with_proration_v1(jsonb, boolean, text, date, boolean, text, bigint, text)',
    'public.employee_rehire_with_level_policy_v4(bigint, date, boolean, text, bigint, text, smallint, boolean)',
    'public.employee_update_profile_and_level_v10(bigint, jsonb, boolean, date, text, date, boolean, text, bigint, text)',
    'public.employee_update_profile_and_level_v11(bigint, jsonb, boolean, date, text, date, boolean, text, bigint, text, bigint, bigint)',
    'public.employee_create_work_schedule_version_v1(bigint, time without time zone, time without time zone, integer, date, bigint, text)',
    'public.employee_level_hire_month_base(date)'] loop
    if to_regprocedure(v_sig) is null then raise exception 'LC02D2_KEEP_FUNCTION_MISSING: %', v_sig; end if;
  end loop;
  if (select prosrc from pg_proc where oid = to_regprocedure('public.employee_update_profile_and_level_v11(bigint, jsonb, boolean, date, text, date, boolean, text, bigint, text, bigint, bigint)'))
       !~ '\memployee_update_profile_and_level_v10\M'
     or (select prosrc from pg_proc where oid = to_regprocedure('public.employee_create_with_proration_v1(jsonb, boolean, text, date, boolean, text, bigint, text)'))
       !~ '\memployee_create_with_schedule_v6\M' then
    raise exception 'LC02D2_KEEP_CHAIN_CHANGED';
  end if;

  -- Snapshot every other function (definition md5, owner, ACL) for the postflight.
  perform set_config('baba.lc02d2_keep', (
    select md5(string_agg(p.oid::text || ':' || md5(pg_get_functiondef(p.oid)) || ':' || p.proowner::text || ':' || coalesce(p.proacl::text, ''), ',' order by p.oid))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind in ('f', 'p') and p.oid <> all (v_targets)), true);
end $$;

drop function public.employee_create_with_schedule_v5(jsonb, boolean, text, bigint, text) restrict;
drop function public.employee_rehire_with_level_policy_v3(bigint, date, boolean, text, bigint, text, smallint) restrict;
drop function public.employee_update_profile_and_level_v9(bigint, jsonb, boolean, date, text, date, text, bigint, text) restrict;
drop function public.employee_update_level_policy_v1(bigint, boolean, date, bigint, text, text, smallint, smallint) restrict;

do $$
declare
  v_sig text;
  v_oid oid;
begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public'
               and p.proname in ('employee_create_with_schedule_v5', 'employee_rehire_with_level_policy_v3',
                                 'employee_update_profile_and_level_v9', 'employee_update_level_policy_v1')) then
    raise exception 'LC02D2_POST_TARGET_STILL_PRESENT';
  end if;
  if (select md5(string_agg(p.oid::text || ':' || md5(pg_get_functiondef(p.oid)) || ':' || p.proowner::text || ':' || coalesce(p.proacl::text, ''), ',' order by p.oid))
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prokind in ('f', 'p')) is distinct from current_setting('baba.lc02d2_keep') then
    raise exception 'LC02D2_POST_OTHER_FUNCTIONS_CHANGED';
  end if;
  foreach v_sig in array array[
    'public.employee_create_with_schedule_v6(jsonb, boolean, text, date, boolean, text, bigint, text)',
    'public.employee_create_with_proration_v1(jsonb, boolean, text, date, boolean, text, bigint, text)',
    'public.employee_rehire_with_level_policy_v4(bigint, date, boolean, text, bigint, text, smallint, boolean)',
    'public.employee_update_profile_and_level_v10(bigint, jsonb, boolean, date, text, date, boolean, text, bigint, text)',
    'public.employee_update_profile_and_level_v11(bigint, jsonb, boolean, date, text, date, boolean, text, bigint, text, bigint, bigint)',
    'public.employee_create_work_schedule_version_v1(bigint, time without time zone, time without time zone, integer, date, bigint, text)'] loop
    v_oid := to_regprocedure(v_sig);
    if v_oid is null or not has_function_privilege('service_role', v_oid, 'EXECUTE')
       or has_function_privilege('anon', v_oid, 'EXECUTE') or has_function_privilege('authenticated', v_oid, 'EXECUTE') then
      raise exception 'LC02D2_POST_KEEP_FUNCTION_ACL: %', v_sig;
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';

commit;
