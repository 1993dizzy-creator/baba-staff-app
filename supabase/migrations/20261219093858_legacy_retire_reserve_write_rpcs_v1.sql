-- BABA-LEGACY-CLEANUP-02E-DB-FINAL: retire superseded reserve writers.
-- Before Production execution, GPT verifies external/manual consumers and current evidence.
-- Execution requires separate Owner approval. Recovery: docs/sql/legacy-cleanup-02e-reserve-rpc-restore.sql.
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
    'public.ledger_confirm_reserve_schedule_v2(bigint, bigint)',
    'public.ledger_create_reserve_entry_v2(bigint, text, numeric, bigint, text, uuid, bigint)',
    'public.ledger_create_reserve_plan_v2(text, numeric, date, bigint, bigint, text, bigint)',
    'public.ledger_generate_reserve_schedule_v2(date, boolean, bigint)',
    'public.ledger_reserve_insert_entry_v2(bigint, text, text, numeric, bigint, text, uuid, bigint)',
    'public.ledger_set_reserve_recurring_v1(bigint, numeric, smallint, date, date, boolean, bigint)',
    'public.ledger_skip_reserve_schedule_v1(bigint, text, bigint)',
    'public.ledger_update_reserve_plan_v2(bigint, numeric, date, bigint, text, bigint)',
    'public.ledger_validate_reserve_fund_account_v1()'
  ] loop
    if to_regprocedure(keep_signature) is null then
      raise exception 'LC02E_KEEP_MISSING: %', keep_signature;
    end if;
  end loop;

  for target in select * from (values
      ('public.ledger_confirm_reserve_schedule_v1(bigint, bigint)', '483d08e90bd78a9c4531eb72789ec623', 'd41d8cd98f00b204e9800998ecf8427e'),
      ('public.ledger_create_reserve_entry_v1(bigint, text, numeric, timestamp with time zone, text, bigint)', '94feff0e8f83636607221db8c925084a', 'd41d8cd98f00b204e9800998ecf8427e'),
      ('public.ledger_create_reserve_plan_v1(text, numeric, date, bigint, text, bigint)', '1ce1d142491c3e7c1f3a53bc4a6a1321', 'd41d8cd98f00b204e9800998ecf8427e'),
      ('public.ledger_update_reserve_plan_v1(bigint, numeric, date, text, bigint)', '89ed6e8518d76d37811b654e9a54cf9b', 'd41d8cd98f00b204e9800998ecf8427e')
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
    and proname in ('ledger_confirm_reserve_schedule_v1', 'ledger_create_reserve_entry_v1', 'ledger_create_reserve_plan_v1', 'ledger_update_reserve_plan_v1') and oid <> all(target_oids)) then
    raise exception 'LC02E_UNEXPECTED_OVERLOAD';
  end if;

  select p.oid::regprocedure::text into caller
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname not in ('pg_catalog','information_schema') and p.oid <> all(target_oids)
    and p.prosrc ~* '\m(ledger_confirm_reserve_schedule_v1|ledger_create_reserve_entry_v1|ledger_create_reserve_plan_v1|ledger_update_reserve_plan_v1)\M'
  limit 1;
  if caller is not null then
    raise exception 'LC02E_TARGET_REFERENCED: %', caller;
  end if;

  other_functions := (select md5(string_agg(md5(jsonb_build_array(p.oid, pg_get_functiondef(p.oid),
      p.proowner, p.proacl::text, obj_description(p.oid,'pg_proc'))::text), '' order by p.oid))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p') and p.oid <> all(target_oids));

  drop function public.ledger_confirm_reserve_schedule_v1(bigint, bigint) restrict;
  drop function public.ledger_create_reserve_entry_v1(bigint, text, numeric, timestamp with time zone, text, bigint) restrict;
  drop function public.ledger_create_reserve_plan_v1(text, numeric, date, bigint, text, bigint) restrict;
  drop function public.ledger_update_reserve_plan_v1(bigint, numeric, date, text, bigint) restrict;

  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace
    and proname in ('ledger_confirm_reserve_schedule_v1', 'ledger_create_reserve_entry_v1', 'ledger_create_reserve_plan_v1', 'ledger_update_reserve_plan_v1')) then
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
