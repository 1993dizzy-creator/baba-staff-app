-- Recovery for 20261219093900_legacy_retire_payroll_contract_create_v1_v5.sql. Definitions captured read-only on 2026-12-19.
-- Execute only with separate Owner approval. Preserve the exact current catalog definitions.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local search_path = pg_catalog, public;

do $preflight$
begin
  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace
    and proname in ('payroll_create_contract_version_v5', 'payroll_create_contract_version_v1')) then
    raise exception 'LC02E_RESTORE_ALREADY_PRESENT';
  end if;
end
$preflight$;

CREATE FUNCTION public.payroll_create_contract_version_v5(p_user_id bigint, p_pay_type text, p_base_salary numeric, p_fixed_raise_amount numeric, p_standard_workdays numeric, p_effective_from date, p_actor_user_id bigint, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS E'\r
declare v_role text;v_schedule public.employee_work_schedule_versions%rowtype;v_minutes integer;\r
begin\r
  perform public.payroll_assert_actor_v2(p_actor_user_id);\r
  perform pg_advisory_xact_lock(p_user_id);\r
  select lower(coalesce(role,'''')) into v_role from public.users where id=p_user_id and is_active and not is_system_account;\r
  if not found then return jsonb_build_object(''status'',''user_not_found'');end if;\r
  if v_role in (''owner'',''master'') then\r
    return public.payroll_create_contract_version_v3(p_user_id,''monthly'',''fixed_monthly'',p_base_salary,p_fixed_raise_amount,p_standard_workdays,540,1,''none'',''ignore'',''ignore'',''ignore'',''unpaid'',p_effective_from,p_actor_user_id,p_note);\r
  end if;\r
  if (select count(*) from public.employee_work_schedule_versions where user_id=p_user_id and effective_from<=p_effective_from and (effective_to is null or effective_to>p_effective_from))=0 then return jsonb_build_object(''status'',''work_schedule_not_found'');end if;\r
  if (select count(*) from public.employee_work_schedule_versions where user_id=p_user_id and effective_from<=p_effective_from and (effective_to is null or effective_to>p_effective_from))>1 then return jsonb_build_object(''status'',''work_schedule_overlap'');end if;\r
  select * into strict v_schedule from public.employee_work_schedule_versions where user_id=p_user_id and effective_from<=p_effective_from and (effective_to is null or effective_to>p_effective_from);\r
  v_minutes:=((extract(hour from v_schedule.end_time)::integer*60+extract(minute from v_schedule.end_time)::integer)-(extract(hour from v_schedule.start_time)::integer*60+extract(minute from v_schedule.start_time)::integer)+1440)%1440-v_schedule.unpaid_break_minutes;\r
  if v_minutes<=0 then return jsonb_build_object(''status'',''invalid_work_schedule'');end if;\r
  return public.payroll_create_contract_version_v3(p_user_id,p_pay_type,''minute'',p_base_salary,p_fixed_raise_amount,p_standard_workdays,v_minutes,1,''none'',''ignore'',''ignore'',''requires_approval'',''unpaid'',p_effective_from,p_actor_user_id,p_note);\r
end ';
alter function public.payroll_create_contract_version_v5(bigint, text, numeric, numeric, numeric, date, bigint, text) owner to postgres;
revoke all on function public.payroll_create_contract_version_v5(bigint, text, numeric, numeric, numeric, date, bigint, text) from public, anon, authenticated;
grant execute on function public.payroll_create_contract_version_v5(bigint, text, numeric, numeric, numeric, date, bigint, text) to service_role;
comment on function public.payroll_create_contract_version_v5(bigint, text, numeric, numeric, numeric, date, bigint, text) is 'payroll_create_contract_version_v4와 동일하나 owner 판정 기준을 users.position=''owner''에서 users.role in (''owner'',''master'')로 옮겼다(lib/payroll/eligibility.ts의 isPayrollOwnerRole과 동일 정의). monthly-payroll-v7 계약 생성 API가 호출하는 최신 버전.';
CREATE FUNCTION public.payroll_create_contract_version_v1(p_user_id bigint, p_pay_type text, p_calculation_basis text, p_base_salary numeric, p_standard_workdays numeric, p_standard_minutes_per_day integer, p_time_block_minutes integer, p_rounding_mode text, p_late_adjustment_mode text, p_early_leave_adjustment_mode text, p_overtime_mode text, p_paid_leave_mode text, p_effective_from date, p_actor_user_id bigint, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS E'\r
declare v_previous public.payroll_contract_versions%rowtype;v_first public.payroll_contract_versions%rowtype;v_created public.payroll_contract_versions%rowtype;v_revision bigint;v_effective_to date;\r
begin\r
  if p_effective_from<date ''2026-07-01'' then return jsonb_build_object(''status'',''invalid_effective_from'');end if;\r
  if p_pay_type=''hourly'' and p_calculation_basis=''day'' then return jsonb_build_object(''status'',''invalid_pay_basis'');end if;\r
  if p_base_salary<>trunc(p_base_salary) then return jsonb_build_object(''status'',''invalid_base_salary'');end if;\r
  perform 1 from public.users where id=p_actor_user_id and is_active=true and role in(''owner'',''master'');\r
  if not found then return jsonb_build_object(''status'',''forbidden'');end if;\r
  perform 1 from public.users where id=p_user_id and is_system_account=false;\r
  if not found then return jsonb_build_object(''status'',''user_not_found'');end if;\r
  perform pg_advisory_xact_lock(p_user_id);\r
  select * into v_previous from public.payroll_contract_versions where user_id=p_user_id and effective_to is null order by effective_from desc limit 1 for update;\r
  if found and p_effective_from<=v_previous.effective_from then\r
    select * into v_first from public.payroll_contract_versions where user_id=p_user_id order by effective_from limit 1 for update;\r
    if p_effective_from>=v_first.effective_from then return jsonb_build_object(''status'',''period_conflict'');end if;\r
    v_effective_to:=v_first.effective_from;\r
  end if;\r
  select coalesce(max(revision),0)+1 into v_revision from public.payroll_contract_versions where user_id=p_user_id;\r
  if v_effective_to is null and v_previous.id is not null then update public.payroll_contract_versions set effective_to=p_effective_from where id=v_previous.id;end if;\r
  insert into public.payroll_contract_versions(user_id,pay_type,calculation_basis,base_salary,standard_workdays,standard_minutes_per_day,time_block_minutes,rounding_mode,late_adjustment_mode,early_leave_adjustment_mode,overtime_mode,paid_leave_mode,effective_from,effective_to,revision,created_by,note)\r
    values(p_user_id,p_pay_type,p_calculation_basis,p_base_salary,p_standard_workdays,p_standard_minutes_per_day,p_time_block_minutes,p_rounding_mode,p_late_adjustment_mode,p_early_leave_adjustment_mode,p_overtime_mode,p_paid_leave_mode,p_effective_from,v_effective_to,v_revision,p_actor_user_id,nullif(btrim(p_note),'''')) returning * into v_created;\r
  insert into public.payroll_contract_audit_logs(contract_version_id,user_id,action,actor_user_id,snapshot,reason) values(v_created.id,p_user_id,''created'',p_actor_user_id,to_jsonb(v_created),nullif(btrim(p_note),''''));\r
  return jsonb_build_object(''status'',''created'',''contract'',to_jsonb(v_created));\r
exception when exclusion_violation or unique_violation then return jsonb_build_object(''status'',''period_conflict'');\r
end ';
alter function public.payroll_create_contract_version_v1(bigint, text, text, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text) owner to postgres;
revoke all on function public.payroll_create_contract_version_v1(bigint, text, text, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text) from public, anon, authenticated;
grant execute on function public.payroll_create_contract_version_v1(bigint, text, text, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text) to service_role;

do $postflight$
declare
  target record;
begin
  for target in select * from (values
      ('public.payroll_create_contract_version_v5(bigint, text, numeric, numeric, numeric, date, bigint, text)', '941c8ac7acaf2ea21b3126adb5b39d2d', '94a9b514f742058151ea2419955dd2a7'),
      ('public.payroll_create_contract_version_v1(bigint, text, text, numeric, numeric, integer, integer, text, text, text, text, text, date, bigint, text)', '83b0d8cc90123d6aa2abce0f096bcdf9', 'd41d8cd98f00b204e9800998ecf8427e')
  ) as t(signature, definition_md5, comment_md5) loop
    if not exists (
      select 1 from pg_proc p where p.oid = to_regprocedure(target.signature)
        and p.prokind = 'f' and md5(pg_get_functiondef(p.oid)) = target.definition_md5
        and md5(coalesce(obj_description(p.oid,'pg_proc'),'')) = target.comment_md5
        and p.proowner = 'postgres'::regrole
        and p.proacl @> '{postgres=X/postgres,service_role=X/postgres}'::aclitem[]
        and p.proacl <@ '{postgres=X/postgres,service_role=X/postgres}'::aclitem[]
    ) then
      raise exception 'LC02E_RESTORE_METADATA_MISMATCH: %', target.signature;
    end if;
  end loop;
end
$postflight$;

notify pgrst, 'reload schema';
commit;
