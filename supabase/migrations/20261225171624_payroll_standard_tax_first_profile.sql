-- BABA-NOTIFICATION-11-B3-A-FIX: the first TNCN profile of an employee, from facts an
-- owner/master confirmed. Additive only: one new function. Existing tables, triggers,
-- payroll_create_tax_setting_version_v1 and the tax calculation are not changed.
begin;

-- Creates revision 1 or nothing. Lock order is the one every related writer already uses:
--   payroll month gates (accounting confirmation, payment, first-month contract)
--   -> employee gate p_user_id (contract create/correct, insurance)
--   -> users rows (role change, deactivation, termination, rehire)
--   -> tax gate 82119 (manual profile, paid-month trigger).
-- Everything is read again under those locks, so a decision never rests on an older read.
-- Refusals are returned as a status; only a forbidden caller, invalid input or a paid
-- month raise.
create function public.payroll_create_standard_tax_setting_v1(
  p_user_id bigint,
  p_resident_confirmed boolean,
  p_contract_term_confirmed boolean,
  p_employee_bears_confirmed boolean,
  p_insurance_enrolled boolean,
  p_dependent_count integer,
  p_accounting_name text,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_locked_month date;
  v_current_month date := date_trunc('month', timezone('Asia/Ho_Chi_Minh', now()))::date;
  v_user public.users%rowtype;
  v_contract public.payroll_contract_versions%rowtype;
  v_contract_count integer;
  v_profile public.payroll_tax_setting_versions%rowtype;
  v_profile_count integer;
  v_enrolled boolean;
  v_name text := btrim(p_accounting_name);
  v_note text;
  v_created jsonb;
begin
  perform public.payroll_assert_actor_v2(p_actor_user_id);
  -- Every fact must be an explicit yes. NULL is "not confirmed", never a default.
  if p_user_id is null
    or p_resident_confirmed is distinct from true
    or p_contract_term_confirmed is distinct from true
    or p_employee_bears_confirmed is distinct from true
    or p_insurance_enrolled is null
    or p_dependent_count is null or p_dependent_count not between 0 and 1000
    or v_name is null or length(v_name) not between 1 and 200 then
    raise exception 'STANDARD_TAX_NOT_CONFIRMED' using errcode = '22023';
  end if;
  v_note := format('표준 자격 확인 등록: 세무 거주자 · 근로계약 3개월 이상 · 세금 직원 부담 · 보험 %s(적용월 기준) · 부양가족 %s명',
    case when p_insurance_enrolled then '가입' else '미가입' end, p_dependent_count);

  -- The month gates need the contract month before the contract itself can be locked.
  select date_trunc('month', min(effective_from))::date into v_locked_month
    from public.payroll_contract_versions where user_id = p_user_id;
  if v_locked_month is not null then
    perform public.payroll_lock_months_v1(array(
      select m::date from generate_series(v_locked_month::timestamp, greatest(v_locked_month, v_current_month)::timestamp, interval '1 month') m));
  end if;
  perform pg_advisory_xact_lock(p_user_id);
  -- The actor row stays locked to the end: a role change or deactivation is either
  -- already visible to this second check or waits for this transaction.
  perform 1 from public.users where id = p_actor_user_id for share;
  perform public.payroll_assert_actor_v2(p_actor_user_id);
  select * into v_user from public.users where id = p_user_id and is_system_account = false for share;
  if not found then return jsonb_build_object('status', 'user_not_found'); end if;
  perform pg_advisory_xact_lock(82119, p_user_id::integer);

  -- Any version counts: manual, future or not_applicable. Only a single profile equal in
  -- every value and in its month is given back: it says that this setting is stored, not
  -- which request stored it.
  select count(*) into v_profile_count from public.payroll_tax_setting_versions where user_id = p_user_id;
  if v_profile_count > 0 then
    select * into v_profile from public.payroll_tax_setting_versions where user_id = p_user_id order by revision limit 1;
    if v_profile_count = 1 and v_profile.revision = 1
      and v_profile.effective_month = v_locked_month
      and v_profile.tax_mode = 'resident_progressive' and v_profile.burden_mode = 'employee_deducted'
      and v_profile.insurance_deduction_mode = 'payroll' and v_profile.dependent_count = p_dependent_count
      and v_profile.accounting_name = v_name and v_profile.note is not distinct from v_note then
      return jsonb_build_object('status', 'existing', 'setting', to_jsonb(v_profile));
    end if;
    return jsonb_build_object('status', 'profile_exists');
  end if;

  select count(*) into v_contract_count from public.payroll_contract_versions where user_id = p_user_id;
  if v_contract_count = 0 then return jsonb_build_object('status', 'contract_required'); end if;
  select * into v_contract from public.payroll_contract_versions where user_id = p_user_id order by effective_from limit 1;
  -- The first contract of the current employment only. A contract that starts before the
  -- hire date belongs to an earlier employment; fixed monthly pay starts on the 1st.
  if v_contract_count <> 1 or v_contract.effective_to is not null
    or lower(coalesce(v_user.role, '')) in ('owner', 'master')
    or v_user.is_active is distinct from true or v_user.termination_date is not null or v_user.hire_date is null
    or v_contract.effective_from < (case when v_contract.calculation_basis = 'fixed_monthly'
      then date_trunc('month', v_user.hire_date)::date else v_user.hire_date end)
    or exists (select 1 from public.employee_level_audit_logs a
      where a.user_id = p_user_id and a.action = 'level_reset_on_rehire') then
    return jsonb_build_object('status', 'manual_required');
  end if;
  -- The contract was created or moved while this call waited: its month is not gated.
  if date_trunc('month', v_contract.effective_from)::date is distinct from v_locked_month then
    return jsonb_build_object('status', 'contract_changed');
  end if;

  -- The version in force in the profile's first month, chosen as payroll chooses it: a
  -- planned enrollment or cancellation does not count. No version in force agrees only
  -- with an explicit "not enrolled"; an unanswered question was refused above.
  select is_enrolled into v_enrolled from public.payroll_insurance_setting_versions
    where user_id = p_user_id and effective_month <= v_locked_month order by effective_month desc, revision desc limit 1;
  if coalesce(v_enrolled, false) <> p_insurance_enrolled then
    return jsonb_build_object('status', 'insurance_mismatch');
  end if;
  if exists (select 1 from public.payroll_accounting_confirmations
      where user_id = p_user_id and payroll_month >= v_locked_month and ended_at is null) then
    return jsonb_build_object('status', 'locked');
  end if;

  -- The one existing writer: same validation, revision, audit columns and paid-month trigger.
  v_created := public.payroll_create_tax_setting_version_v1(p_user_id, v_locked_month, 'resident_progressive',
    p_dependent_count, 'employee_deducted', v_name, 'payroll', 0, p_actor_user_id, v_note);
  if (v_created->>'revision')::bigint is distinct from 1 then
    raise exception 'STANDARD_TAX_NOT_FIRST' using errcode = '55000';
  end if;
  return jsonb_build_object('status', 'created', 'setting', v_created);
end $$;

revoke all on function public.payroll_create_standard_tax_setting_v1(
  bigint, boolean, boolean, boolean, boolean, integer, text, bigint) from public, anon, authenticated;
grant execute on function public.payroll_create_standard_tax_setting_v1(
  bigint, boolean, boolean, boolean, boolean, integer, text, bigint) to service_role;

commit;
