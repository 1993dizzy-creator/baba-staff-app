-- BABA-LEGACY-CLEANUP-02D-3: drop the 3 legacy payroll contract-correction RPCs (v1-v3), keep v4 + core_v2.
-- NOT APPLIED. Production apply is a separate step, done by GPT after its review and the Owner's approval,
-- and only once the operating preconditions in the 02D-3 report are met.
-- 02C (20261202165848), 02D-1 (20261202174426) and 02D-2 (20261204144951), all not applied, are independent of this file.
--
-- Drops ONLY (exact production signatures), in this order:
--   payroll_correct_latest_unused_contract_v3(13 args)  -- calls v1 internally
--   payroll_correct_latest_unused_contract_v2(13 args)  -- calls v1 internally
--   payroll_correct_latest_unused_contract_v1(21 args)
-- Keeps payroll_correct_latest_unused_contract_v4 (-> core_v2), payroll_correct_latest_unused_contract_core_v2,
-- payroll_assert_actor_v2 and every other function, table and row.
-- The app calls only v4 (app/api/admin/payroll/contracts/correct/route.ts) since 5e655e73 (2026-08-07).
--
-- DROP FUNCTION ... RESTRICT, no CASCADE, no table DDL, no DML. One transaction with bounded lock and
-- statement waits: any failed check rolls back every drop (no partial removal).
-- Preflight aborts the whole migration with LC02D3_* if any of these fail:
--   * all 3 targets exist with these exact signatures;
--   * each target has no catalog dependents (pg_depend: views, triggers, policies, defaults);
--   * no target belongs to an extension;
--   * no target is executable by PUBLIC, anon or authenticated;
--   * no function body outside the 3 targets (any non-system schema) names a target
--     (v2/v3 -> v1 inside the target set is expected and allowed);
--   * v4, core_v2 and payroll_assert_actor_v2 exist, and v4 still calls core_v2.
-- Postflight (same transaction):
--   * the 3 targets are gone;
--   * every other public function/procedure is unchanged: definition md5, owner and ACL;
--   * v4, core_v2 and payroll_assert_actor_v2 are still executable by service_role only.
--
-- Restore: docs/sql/legacy-cleanup-02d3-payroll-correct-rpc-restore.sql recreates the 3 functions (v1 first) exactly as
-- production had them on 2026-12-04 (md5 of pg_get_functiondef, owner, SECURITY DEFINER, search_path, ACL and
-- comments all verified inside the restore).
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
      ('payroll_correct_latest_unused_contract_v3', 'public.payroll_correct_latest_unused_contract_v3(bigint, bigint, bigint, bigint, date, text, numeric, numeric, numeric, date, bigint, text, text)'),
      ('payroll_correct_latest_unused_contract_v2', 'public.payroll_correct_latest_unused_contract_v2(bigint, bigint, bigint, bigint, date, text, numeric, numeric, numeric, date, bigint, text, text)'),
      ('payroll_correct_latest_unused_contract_v1', 'public.payroll_correct_latest_unused_contract_v1(bigint, bigint, bigint, bigint, date, text, text, numeric, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text, text)')
    ) as t(name, signature)
  loop
    v_oid := to_regprocedure(v_target.signature);
    if v_oid is null then raise exception 'LC02D3_TARGET_MISSING: %', v_target.signature; end if;
    v_bad := case
      when exists (select 1 from pg_depend d where d.refclassid = 'pg_proc'::regclass and d.refobjid = v_oid) then 'dependent_object'
      when exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = v_oid and d.deptype = 'e') then 'extension_member'
      when exists (select 1 from aclexplode((select proacl from pg_proc where oid = v_oid)) x where x.grantee = 0)
        or (select proacl from pg_proc where oid = v_oid) is null then 'public_execute'
      when has_function_privilege('anon', v_oid, 'EXECUTE') then 'anon_execute'
      when has_function_privilege('authenticated', v_oid, 'EXECUTE') then 'authenticated_execute'
      else null end;
    if v_bad is not null then raise exception 'LC02D3_TARGET_NOT_REMOVABLE: % (%)', v_target.name, v_bad; end if;
    v_targets := v_targets || v_oid;
  end loop;

  -- No function outside the target set (any non-system schema) may still name a target.
  select string_agg(n.nspname || '.' || p.proname || ' -> ' || m[1], ', ') into v_bad
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join lateral regexp_matches(p.prosrc, '\m(payroll_correct_latest_unused_contract_v[123])\M', 'g') m
  where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
    and p.oid <> all (v_targets);
  if v_bad is not null then raise exception 'LC02D3_TARGET_REFERENCED: %', v_bad; end if;

  -- The current path stays: v4 -> core_v2, both guarded by payroll_assert_actor_v2.
  foreach v_sig in array array[
    'public.payroll_correct_latest_unused_contract_v4(bigint, bigint, bigint, bigint, date, text, numeric, numeric, numeric, date, bigint, text, text)',
    'public.payroll_correct_latest_unused_contract_core_v2(bigint, bigint, bigint, bigint, date, text, text, numeric, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text, text)',
    'public.payroll_assert_actor_v2(bigint)'] loop
    if to_regprocedure(v_sig) is null then raise exception 'LC02D3_KEEP_FUNCTION_MISSING: %', v_sig; end if;
  end loop;
  if (select prosrc from pg_proc where oid = to_regprocedure('public.payroll_correct_latest_unused_contract_v4(bigint, bigint, bigint, bigint, date, text, numeric, numeric, numeric, date, bigint, text, text)'))
       !~ '\mpayroll_correct_latest_unused_contract_core_v2\M' then
    raise exception 'LC02D3_KEEP_CHAIN_CHANGED';
  end if;

  -- Snapshot every other function (definition md5, owner, ACL) for the postflight.
  perform set_config('baba.lc02d3_keep', (
    select md5(string_agg(p.oid::text || ':' || md5(pg_get_functiondef(p.oid)) || ':' || p.proowner::text || ':' || coalesce(p.proacl::text, ''), ',' order by p.oid))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind in ('f', 'p') and p.oid <> all (v_targets)), true);
end $$;

drop function public.payroll_correct_latest_unused_contract_v3(bigint, bigint, bigint, bigint, date, text, numeric, numeric, numeric, date, bigint, text, text) restrict;
drop function public.payroll_correct_latest_unused_contract_v2(bigint, bigint, bigint, bigint, date, text, numeric, numeric, numeric, date, bigint, text, text) restrict;
drop function public.payroll_correct_latest_unused_contract_v1(bigint, bigint, bigint, bigint, date, text, text, numeric, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text, text) restrict;

do $$
declare
  v_sig text;
  v_oid oid;
begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname ~ '^payroll_correct_latest_unused_contract_v[123]$') then
    raise exception 'LC02D3_POST_TARGET_STILL_PRESENT';
  end if;
  if (select md5(string_agg(p.oid::text || ':' || md5(pg_get_functiondef(p.oid)) || ':' || p.proowner::text || ':' || coalesce(p.proacl::text, ''), ',' order by p.oid))
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prokind in ('f', 'p')) is distinct from current_setting('baba.lc02d3_keep') then
    raise exception 'LC02D3_POST_OTHER_FUNCTIONS_CHANGED';
  end if;
  foreach v_sig in array array[
    'public.payroll_correct_latest_unused_contract_v4(bigint, bigint, bigint, bigint, date, text, numeric, numeric, numeric, date, bigint, text, text)',
    'public.payroll_correct_latest_unused_contract_core_v2(bigint, bigint, bigint, bigint, date, text, text, numeric, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text, text)',
    'public.payroll_assert_actor_v2(bigint)'] loop
    v_oid := to_regprocedure(v_sig);
    if v_oid is null or not has_function_privilege('service_role', v_oid, 'EXECUTE')
       or has_function_privilege('anon', v_oid, 'EXECUTE') or has_function_privilege('authenticated', v_oid, 'EXECUTE') then
      raise exception 'LC02D3_POST_KEEP_FUNCTION_ACL: %', v_sig;
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';

commit;
