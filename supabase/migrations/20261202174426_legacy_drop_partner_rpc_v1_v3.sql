-- BABA-LEGACY-CLEANUP-02D-1: drop the 9 legacy Business Partner RPCs (v1-v3), keep v4.
-- NOT APPLIED. Production apply is a separate step, done by GPT after its review and the Owner's approval,
-- and only once the operating preconditions in the 02D-1 report are met.
-- 02C (20261202165848, not applied) is independent of this file; neither depends on the other.
--
-- Drops ONLY (exact production signatures):
--   business_partner_create_v1 / _v2 / _v3
--   business_partner_update_v1 / _v2 / _v3
--   business_partner_review_supplier_alias_v1 / _v2 / _v3
-- Keeps business_partner_create_v4, business_partner_update_v4, business_partner_review_supplier_alias_v4,
-- business_partner_archive_supplier_alias_v1 and every other function, table and row.
-- The app calls only v4 (app/api/admin/partners/route.ts, [id]/route.ts, aliases/[id]/route.ts) since
-- commit 310d922f (2026-08-24).
--
-- DROP FUNCTION ... RESTRICT, no CASCADE, no table DDL, no DML. One transaction with bounded lock and
-- statement waits: any failed check rolls back every drop (no partial removal).
-- Preflight aborts the whole migration with LC02D1_* if any of these fail:
--   * all 9 targets exist with these exact signatures;
--   * each target has no catalog dependents (pg_depend: views, triggers, policies, defaults);
--   * no target belongs to an extension;
--   * no target is executable by PUBLIC, anon or authenticated;
--   * no other function body in any non-system schema names a target;
--   * the 4 kept partner RPCs exist.
-- Postflight (same transaction):
--   * the 9 targets are gone;
--   * every other function is unchanged: definition md5, owner and ACL;
--   * the 4 kept RPCs are still executable by service_role only.
--
-- Restore: docs/sql/legacy-cleanup-02d1-partner-rpc-restore.sql recreates the 9 functions exactly as
-- production had them on 2026-12-03 (md5 of pg_get_functiondef, owner, SECURITY DEFINER, search_path,
-- ACL and comment all verified inside the restore).
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
declare
  v_target record;
  v_oid oid;
  v_bad text;
  v_targets oid[] := '{}';
begin
  for v_target in
    select * from (values
      ('business_partner_create_v1',                'public.business_partner_create_v1(text, text, text, integer, text, text, text, boolean, bigint, bigint)'),
      ('business_partner_create_v2',                'public.business_partner_create_v2(text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint)'),
      ('business_partner_create_v3',                'public.business_partner_create_v3(text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint)'),
      ('business_partner_update_v1',                'public.business_partner_update_v1(bigint, text, text, text, integer, text, text, text, boolean, bigint, bigint)'),
      ('business_partner_update_v2',                'public.business_partner_update_v2(bigint, text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint)'),
      ('business_partner_update_v3',                'public.business_partner_update_v3(bigint, text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint)'),
      ('business_partner_review_supplier_alias_v1', 'public.business_partner_review_supplier_alias_v1(bigint, text, bigint, text, text, text, integer, text, text, text, bigint)'),
      ('business_partner_review_supplier_alias_v2', 'public.business_partner_review_supplier_alias_v2(bigint, text, bigint, text, text, text, text, text, integer, text, text, text, bigint)'),
      ('business_partner_review_supplier_alias_v3', 'public.business_partner_review_supplier_alias_v3(bigint, text, bigint, text, text, text, text, text, integer, bigint, text, text, text, bigint)')
    ) as t(name, signature)
  loop
    v_oid := to_regprocedure(v_target.signature);
    if v_oid is null then raise exception 'LC02D1_TARGET_MISSING: %', v_target.signature; end if;
    v_bad := case
      when exists (select 1 from pg_depend d where d.refclassid = 'pg_proc'::regclass and d.refobjid = v_oid) then 'dependent_object'
      when exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = v_oid and d.deptype = 'e') then 'extension_member'
      when exists (select 1 from aclexplode((select proacl from pg_proc where oid = v_oid)) x where x.grantee = 0)
        or (select proacl from pg_proc where oid = v_oid) is null then 'public_execute'
      when has_function_privilege('anon', v_oid, 'EXECUTE') then 'anon_execute'
      when has_function_privilege('authenticated', v_oid, 'EXECUTE') then 'authenticated_execute'
      else null end;
    if v_bad is not null then raise exception 'LC02D1_TARGET_NOT_REMOVABLE: % (%)', v_target.name, v_bad; end if;
    v_targets := v_targets || v_oid;
  end loop;

  -- No other function body (any non-system schema) may still name a target.
  select string_agg(n.nspname || '.' || p.proname || ' -> ' || m[1], ', ') into v_bad
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join lateral regexp_matches(p.prosrc, '\m(business_partner_(?:create|update|review_supplier_alias)_v[123])\M', 'g') m
  where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
    and p.oid <> all (v_targets);
  if v_bad is not null then raise exception 'LC02D1_TARGET_REFERENCED: %', v_bad; end if;

  if to_regprocedure('public.business_partner_create_v4(text, text, text, text, text, integer, bigint, bigint, text, text, text, boolean, bigint, bigint, integer[])') is null
     or to_regprocedure('public.business_partner_update_v4(bigint, text, text, text, text, text, integer, bigint, bigint, text, text, text, boolean, bigint, bigint, integer[])') is null
     or to_regprocedure('public.business_partner_review_supplier_alias_v4(bigint, text, bigint, text, text, text, text, text, integer, bigint, bigint, text, text, text, bigint, integer[])') is null
     or to_regprocedure('public.business_partner_archive_supplier_alias_v1(bigint, bigint)') is null then
    raise exception 'LC02D1_KEEP_FUNCTION_MISSING';
  end if;

  -- Snapshot every other function (definition md5, owner, ACL) for the postflight.
  perform set_config('baba.lc02d1_keep', (
    select md5(string_agg(p.oid::text || ':' || md5(pg_get_functiondef(p.oid)) || ':' || p.proowner::text || ':' || coalesce(p.proacl::text, ''), ',' order by p.oid))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind in ('f', 'p') and p.oid <> all (v_targets)), true);
end $$;

drop function public.business_partner_create_v1(text, text, text, integer, text, text, text, boolean, bigint, bigint) restrict;
drop function public.business_partner_create_v2(text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint) restrict;
drop function public.business_partner_create_v3(text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint) restrict;
drop function public.business_partner_update_v1(bigint, text, text, text, integer, text, text, text, boolean, bigint, bigint) restrict;
drop function public.business_partner_update_v2(bigint, text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint) restrict;
drop function public.business_partner_update_v3(bigint, text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint) restrict;
drop function public.business_partner_review_supplier_alias_v1(bigint, text, bigint, text, text, text, integer, text, text, text, bigint) restrict;
drop function public.business_partner_review_supplier_alias_v2(bigint, text, bigint, text, text, text, text, text, integer, text, text, text, bigint) restrict;
drop function public.business_partner_review_supplier_alias_v3(bigint, text, bigint, text, text, text, text, text, integer, bigint, text, text, text, bigint) restrict;

do $$
declare
  v_sig text;
  v_oid oid;
begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname ~ '^business_partner_(create|update|review_supplier_alias)_v[123]$') then
    raise exception 'LC02D1_POST_TARGET_STILL_PRESENT';
  end if;
  if (select md5(string_agg(p.oid::text || ':' || md5(pg_get_functiondef(p.oid)) || ':' || p.proowner::text || ':' || coalesce(p.proacl::text, ''), ',' order by p.oid))
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prokind in ('f', 'p')) is distinct from current_setting('baba.lc02d1_keep') then
    raise exception 'LC02D1_POST_OTHER_FUNCTIONS_CHANGED';
  end if;
  foreach v_sig in array array[
    'public.business_partner_create_v4(text, text, text, text, text, integer, bigint, bigint, text, text, text, boolean, bigint, bigint, integer[])',
    'public.business_partner_update_v4(bigint, text, text, text, text, text, integer, bigint, bigint, text, text, text, boolean, bigint, bigint, integer[])',
    'public.business_partner_review_supplier_alias_v4(bigint, text, bigint, text, text, text, text, text, integer, bigint, bigint, text, text, text, bigint, integer[])',
    'public.business_partner_archive_supplier_alias_v1(bigint, bigint)'] loop
    v_oid := to_regprocedure(v_sig);
    if v_oid is null or not has_function_privilege('service_role', v_oid, 'EXECUTE')
       or has_function_privilege('anon', v_oid, 'EXECUTE') or has_function_privilege('authenticated', v_oid, 'EXECUTE') then
      raise exception 'LC02D1_POST_KEEP_FUNCTION_ACL: %', v_sig;
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';

commit;
