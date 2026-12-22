-- BABA-PAYROLL-STATUS: accounting confirmation is a state of its own, between the
-- APP calculation and the payment. Existing payment, cancellation, tax-total and
-- ledger functions are not redefined; one trigger checks what they are about to store.
begin;

-- One confirmation request: the accounting document it was read from, and the
-- month-level director insurance stated by that document.
create table public.payroll_accounting_sources (
  request_id uuid primary key,
  seq bigint generated always as identity unique,
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  payroll_month date not null check (payroll_month = date_trunc('month', payroll_month)::date),
  source_id text check (length(source_id) <= 300),
  source_version text check (length(source_version) <= 300),
  source_fingerprint text check (length(source_fingerprint) <= 300),
  director_insurance_amount bigint not null check (director_insurance_amount >= 0),
  confirmed_by bigint not null references public.users(id),
  confirmed_at timestamptz not null default now(),
  result jsonb not null
);
create index payroll_accounting_sources_document
  on public.payroll_accounting_sources (payroll_month, lower(source_id), seq);

-- No row means "not confirmed". Every amount is NOT NULL, so an explicit 0 is a
-- confirmed zero and can never stand in for a missing value.
create table public.payroll_accounting_confirmations (
  id bigint generated always as identity primary key,
  request_id uuid not null references public.payroll_accounting_sources(request_id),
  payroll_month date not null,
  user_id bigint not null references public.users(id),
  basis text not null check (basis in ('statement', 'exception')),
  source_ref text check (length(source_ref) <= 200),
  approval_reference text check (length(approval_reference) <= 500),
  app_source_hash text not null check (app_source_hash ~ '^[0-9a-f]{64}$'),
  app_amounts jsonb not null check (jsonb_typeof(app_amounts) = 'object'),
  employee_insurance_amount bigint not null check (employee_insurance_amount >= 0),
  employer_insurance_amount bigint not null check (employer_insurance_amount >= 0),
  employee_pit_amount bigint not null check (employee_pit_amount >= 0),
  company_pit_amount bigint not null check (company_pit_amount >= 0),
  net_amount bigint not null check (net_amount >= 0),
  difference_reason text check (length(difference_reason) <= 500),
  confirmed_by bigint not null references public.users(id),
  confirmed_at timestamptz not null default now(),
  paid_payment_id bigint references public.payroll_employee_payments(id),
  ended_at timestamptz,
  ended_by bigint references public.users(id),
  -- source_superseded: a newer version of the same accounting document was used.
  end_reason text check (end_reason in ('replaced', 'revoked', 'payment_cancelled', 'source_superseded')),
  end_note text check (length(end_note) <= 500),
  check ((ended_at is null) = (end_reason is null)),
  check (basis <> 'statement' or nullif(btrim(source_ref), '') is not null),
  check (basis <> 'exception' or nullif(btrim(approval_reference), '') is not null)
);
create unique index payroll_accounting_confirmations_active
  on public.payroll_accounting_confirmations (payroll_month, user_id) where ended_at is null;
-- One statement row belongs to one employee.
create unique index payroll_accounting_confirmations_active_ref
  on public.payroll_accounting_confirmations (payroll_month, lower(btrim(source_ref)))
  where ended_at is null and basis = 'statement';
create index payroll_accounting_confirmations_history
  on public.payroll_accounting_confirmations (payroll_month, user_id, id);

alter table public.payroll_accounting_sources enable row level security;
alter table public.payroll_accounting_confirmations enable row level security;
revoke all on public.payroll_accounting_sources, public.payroll_accounting_confirmations
  from public, anon, authenticated, service_role;
grant select on public.payroll_accounting_sources, public.payroll_accounting_confirmations to service_role;

-- State of the stored rows the APP payroll of one employee is calculated from.
-- The server reads it before it calculates; confirmation and payment read it again
-- under their locks. A source committed in between can then not be confirmed or paid
-- on the old calculation. Insurance and TNCN settings are left out on purpose: the
-- accounting confirmation replaces those amounts.
create function payroll_payment_private.source_state_shared(p_month date) returns text
language sql stable security definer set search_path = pg_catalog, public set timezone = 'UTC' as $$
  select md5(concat_ws('|',
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.store_setting_versions v),
    (select jsonb_agg(to_jsonb(v) order by v.setting_version_id)::text from public.store_attendance_policies v),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.store_business_hours v),
    (select jsonb_agg(to_jsonb(v) order by v.year)::text from public.store_holiday_calendars v
      where v.year = extract(year from p_month)::integer),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.store_holidays v
      where v.calendar_year = extract(year from p_month)::integer),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.store_holiday_operation_policies v
      join public.store_holidays h on h.id = v.holiday_id and h.calendar_year = extract(year from p_month)::integer),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.payroll_attendance_bonus_policy_versions v),
    (select jsonb_agg(jsonb_build_array(v.late_major_threshold_minutes, v.late_minor_penalty_minutes,
      v.late_major_penalty_rate_bp, v.unauthorized_absence_penalty_days))::text from public.payroll_settings v)))
$$;
create function payroll_payment_private.source_state(p_month date, p_user_id bigint, p_shared text) returns text
language sql stable security definer set search_path = pg_catalog, public set timezone = 'UTC' as $$
  select md5(concat_ws('|', p_shared,
    (select (to_jsonb(v) - 'password')::text from public.users v where v.id = p_user_id),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.payroll_contract_versions v where v.user_id = p_user_id),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.employee_work_schedule_versions v where v.user_id = p_user_id),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.employee_level_program_versions v where v.user_id = p_user_id),
    (select jsonb_agg(to_jsonb(v))::text from public.payroll_first_month_policies v where v.user_id = p_user_id),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.payroll_attendance_bonus_eligibility_versions v
      where v.user_id = p_user_id),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.attendance_records v
      where v.user_id = p_user_id and v.work_date >= p_month and v.work_date < (p_month + interval '1 month')::date),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.attendance_record_manual_overrides v
      join public.attendance_records a on a.id = v.attendance_record_id
      where a.user_id = p_user_id and a.work_date >= p_month and a.work_date < (p_month + interval '1 month')::date),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.payroll_part_time_extra_work_decisions v
      where v.user_id = p_user_id and v.payroll_month = p_month),
    (select jsonb_agg(to_jsonb(v) order by v.id)::text from public.payroll_monthly_adjustments v
      where v.user_id = p_user_id and v.payroll_month = p_month)))
$$;
create function public.payroll_source_states_v1(p_month date, p_user_ids bigint[]) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare v_shared text;
begin
  if p_month is null or not isfinite(p_month) or p_month <> date_trunc('month', p_month)::date
     or coalesce(cardinality(p_user_ids), 0) not between 1 and 250 then
    raise exception 'PAYROLL_ACCOUNTING_INVALID' using errcode = '22023';
  end if;
  v_shared := payroll_payment_private.source_state_shared(p_month);
  return (select jsonb_object_agg(u, payroll_payment_private.source_state(p_month, u, v_shared))
    from (select distinct u from unnest(p_user_ids) u where u is not null) ids);
end $$;

create function public.payroll_confirm_accounting_v1(
  p_request_id uuid, p_request_hash text, p_month date, p_source jsonb, p_rows jsonb, p_actor_user_id bigint
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_previous public.payroll_accounting_sources%rowtype;
  v_batch public.payroll_payment_batches%rowtype;
  v_row record;
  v_users bigint[] := '{}';
  v_director bigint;
  v_source_id text := nullif(btrim(p_source->>'sourceId'), '');
  v_version text := nullif(btrim(p_source->>'sourceVersion'), '');
  v_fingerprint text := nullif(btrim(p_source->>'sourceFingerprint'), '');
  v_latest public.payroll_accounting_sources%rowtype;
  v_shared text;
  v_superseded integer := 0;
  v_result jsonb;
begin
  perform public.payroll_assert_actor_v2(p_actor_user_id);
  if p_request_id is null or coalesce(p_request_hash, '') !~ '^[0-9a-f]{64}$'
     or p_month is null or not isfinite(p_month) or p_month <> date_trunc('month', p_month)::date
     or jsonb_typeof(p_source) is distinct from 'object'
     or jsonb_typeof(p_source->'directorInsuranceAmount') is distinct from 'number'
     or jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'PAYROLL_ACCOUNTING_INVALID' using errcode = '22023';
  end if;

  -- The same month gate as payment and cancellation: neither can interleave.
  perform public.payroll_lock_months_v1(array[p_month]);

  select * into v_previous from public.payroll_accounting_sources where request_id = p_request_id;
  if found then
    if v_previous.request_hash <> p_request_hash or v_previous.confirmed_by <> p_actor_user_id
       or v_previous.payroll_month <> p_month then
      raise exception 'PAYROLL_ACCOUNTING_REQUEST_CONFLICT' using errcode = '55000';
    end if;
    return v_previous.result;
  end if;

  if p_month >= date_trunc('month', timezone('Asia/Ho_Chi_Minh', now()))::date then
    raise exception 'PAYROLL_MONTH_NOT_CLOSED' using errcode = '55000';
  end if;
  if p_month = date '2026-10-01' then
    raise exception 'PAYROLL_SPECIAL_SETTLEMENT_COMPLETED' using errcode = '55000';
  end if;
  v_director := (p_source->>'directorInsuranceAmount')::bigint;
  if v_director < 0 or jsonb_array_length(p_rows) not between 1 and 250 then
    raise exception 'PAYROLL_ACCOUNTING_INVALID' using errcode = '22023';
  end if;

  select * into v_batch from public.payroll_payment_batches where payroll_month = p_month for update;
  if v_batch.status = 'completed' then
    raise exception 'PAYROLL_BATCH_COMPLETED' using errcode = '55000';
  end if;
  -- A started batch already carries its director insurance amount.
  if v_batch.id is not null and v_batch.director_insurance_amount <> v_director then
    raise exception 'PAYROLL_ACCOUNTING_DIRECTOR_CONFLICT' using errcode = '55000';
  end if;

  v_shared := payroll_payment_private.source_state_shared(p_month);
  for v_row in
    select * from jsonb_to_recordset(p_rows) as r(
      "userId" bigint, basis text, "sourceRef" text, "approvalReference" text, "appSourceHash" text,
      "sourceState" text, app jsonb,
      "employeeInsuranceAmount" bigint, "employerInsuranceAmount" bigint, "employeePitAmount" bigint,
      "companyPitAmount" bigint, "netAmount" bigint, "differenceReason" text)
  loop
    if v_row."userId" is null or v_row."userId" = any(v_users)
       or v_row.basis is null or v_row.basis not in ('statement', 'exception')
       or (v_row.basis = 'statement' and (nullif(btrim(v_row."sourceRef"), '') is null
         or v_source_id is null or coalesce(v_version, v_fingerprint) is null))
       or (v_row.basis = 'exception' and nullif(btrim(v_row."approvalReference"), '') is null)
       or coalesce(v_row."appSourceHash", '') !~ '^[0-9a-f]{64}$'
       or jsonb_typeof(v_row.app->'preInsurancePayoutAmount') is distinct from 'number'
       or jsonb_typeof(v_row.app->'advanceAmount') is distinct from 'number'
       or least(v_row."employeeInsuranceAmount", v_row."employerInsuranceAmount", v_row."employeePitAmount",
         v_row."companyPitAmount", v_row."netAmount") < 0
       or num_nulls(v_row."employeeInsuranceAmount", v_row."employerInsuranceAmount", v_row."employeePitAmount",
         v_row."companyPitAmount", v_row."netAmount") > 0 then
      raise exception 'PAYROLL_ACCOUNTING_INVALID' using errcode = '22023';
    end if;
    -- The confirmed net must follow from the APP pay and the confirmed deductions,
    -- or the difference must be explained.
    if (v_row.app->>'preInsurancePayoutAmount')::bigint - v_row."employeeInsuranceAmount" - v_row."employeePitAmount"
         - (v_row.app->>'advanceAmount')::bigint <> v_row."netAmount"
       and nullif(btrim(v_row."differenceReason"), '') is null then
      raise exception 'PAYROLL_ACCOUNTING_REASON_REQUIRED' using errcode = '22023';
    end if;
    -- The APP payroll was calculated before this lock; its rows must be unchanged.
    if v_row."sourceState" is distinct from payroll_payment_private.source_state(p_month, v_row."userId", v_shared) then
      raise exception 'PAYROLL_ACCOUNTING_SOURCE_CHANGED' using errcode = '55000';
    end if;
    v_users := v_users || v_row."userId";
  end loop;

  if exists (select 1 from public.payroll_employee_payments p
      where p.payroll_batch_id = v_batch.id and p.user_id = any(v_users) and p.payment_status = 'paid') then
    raise exception 'PAYROLL_EMPLOYEE_ALREADY_PAID' using errcode = '55000';
  end if;
  if v_batch.id is not null and exists (select 1 from unnest(v_users) u where not exists (
      select 1 from public.payroll_employee_payments p where p.payroll_batch_id = v_batch.id and p.user_id = u)) then
    raise exception 'PAYROLL_EMPLOYEE_NOT_IN_BATCH' using errcode = '55000';
  end if;
  -- One document has one current version. Confirming even one employee from a changed
  -- version ends every other unpaid confirmation read from the older one: its amounts
  -- may have changed too. Paid rows, other documents and approved exceptions stay.
  if v_source_id is not null then
    select * into v_latest from public.payroll_accounting_sources
      where payroll_month = p_month and lower(source_id) = lower(v_source_id) order by seq desc limit 1;
    if found and (lower(v_latest.source_version), lower(v_latest.source_fingerprint))
         is distinct from (lower(v_version), lower(v_fingerprint)) then
      if exists (select 1 from public.payroll_accounting_sources
          where payroll_month = p_month and lower(source_id) = lower(v_source_id)
            and (lower(source_version), lower(source_fingerprint))
              is not distinct from (lower(v_version), lower(v_fingerprint))) then
        raise exception 'PAYROLL_ACCOUNTING_SOURCE_OUTDATED' using errcode = '55000';
      end if;
      update public.payroll_accounting_confirmations c
        set ended_at = now(), ended_by = p_actor_user_id, end_reason = 'source_superseded'
        from public.payroll_accounting_sources s
        where s.request_id = c.request_id and lower(s.source_id) = lower(v_source_id)
          and c.payroll_month = p_month and c.basis = 'statement' and c.ended_at is null
          and c.paid_payment_id is null and c.user_id <> all(v_users);
      get diagnostics v_superseded = row_count;
    end if;
  end if;

  if exists (select 1 from public.payroll_accounting_confirmations c
      join public.payroll_accounting_sources s on s.request_id = c.request_id
      where c.payroll_month = p_month and c.ended_at is null and c.user_id <> all(v_users)
        and s.director_insurance_amount <> v_director) then
    raise exception 'PAYROLL_ACCOUNTING_DIRECTOR_CONFLICT' using errcode = '55000';
  end if;

  v_result := jsonb_build_object('requestId', p_request_id, 'month', to_char(p_month, 'YYYY-MM'),
    'confirmedCount', cardinality(v_users), 'supersededCount', v_superseded);
  insert into public.payroll_accounting_sources(request_id, request_hash, payroll_month, source_id, source_version,
    source_fingerprint, director_insurance_amount, confirmed_by, result)
  values (p_request_id, p_request_hash, p_month, v_source_id, v_version, v_fingerprint, v_director, p_actor_user_id, v_result);
  update public.payroll_accounting_confirmations
    set ended_at = now(), ended_by = p_actor_user_id, end_reason = 'replaced'
    where payroll_month = p_month and user_id = any(v_users) and ended_at is null;
  begin
    insert into public.payroll_accounting_confirmations(request_id, payroll_month, user_id, basis, source_ref,
      approval_reference, app_source_hash, app_amounts, employee_insurance_amount, employer_insurance_amount,
      employee_pit_amount, company_pit_amount, net_amount, difference_reason, confirmed_by)
    select p_request_id, p_month, r."userId", r.basis, nullif(btrim(r."sourceRef"), ''),
      nullif(btrim(r."approvalReference"), ''), r."appSourceHash", r.app, r."employeeInsuranceAmount",
      r."employerInsuranceAmount", r."employeePitAmount", r."companyPitAmount", r."netAmount",
      nullif(btrim(r."differenceReason"), ''), p_actor_user_id
    from jsonb_to_recordset(p_rows) as r(
      "userId" bigint, basis text, "sourceRef" text, "approvalReference" text, "appSourceHash" text, app jsonb,
      "employeeInsuranceAmount" bigint, "employerInsuranceAmount" bigint, "employeePitAmount" bigint,
      "companyPitAmount" bigint, "netAmount" bigint, "differenceReason" text)
    order by r."userId";
  exception when unique_violation then
    raise exception 'PAYROLL_ACCOUNTING_SOURCE_REF_DUPLICATE' using errcode = '55000';
  end;
  return v_result;
end $$;

create function public.payroll_revoke_accounting_v1(
  p_month date, p_confirmation_id bigint, p_reason text, p_actor_user_id bigint
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare v_row public.payroll_accounting_confirmations%rowtype;
begin
  perform public.payroll_assert_actor_v2(p_actor_user_id);
  if p_month is null or p_confirmation_id is null or nullif(btrim(p_reason), '') is null or length(p_reason) > 500 then
    raise exception 'PAYROLL_ACCOUNTING_INVALID' using errcode = '22023';
  end if;
  perform public.payroll_lock_months_v1(array[p_month]);
  select * into v_row from public.payroll_accounting_confirmations
    where id = p_confirmation_id and payroll_month = p_month for update;
  if not found or v_row.ended_at is not null then
    raise exception 'PAYROLL_ACCOUNTING_NOT_CONFIRMED' using errcode = '55000';
  end if;
  if v_row.paid_payment_id is not null then
    raise exception 'PAYROLL_EMPLOYEE_ALREADY_PAID' using errcode = '55000';
  end if;
  update public.payroll_accounting_confirmations
    set ended_at = now(), ended_by = p_actor_user_id, end_reason = 'revoked', end_note = btrim(p_reason)
    where id = v_row.id;
  return jsonb_build_object('confirmationId', v_row.id, 'userId', v_row.user_id);
end $$;

-- Runs inside every existing payment and cancellation path. The stored snapshot is
-- what the tax totals, company cost and ledger read, so it must carry exactly the
-- confirmed amounts. Rows that are already paid are never re-checked or rewritten.
create function payroll_payment_private.accounting_payment_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_batch public.payroll_payment_batches%rowtype;
  v_row public.payroll_accounting_confirmations%rowtype;
  v_director bigint;
  v_snapshot jsonb := new.calculation_snapshot;
begin
  if tg_op = 'UPDATE' and old.payment_status = 'paid' then
    if new.payment_status is distinct from 'paid' then
      -- Paying again needs a fresh look at the accounting document.
      update public.payroll_accounting_confirmations
        set ended_at = now(), end_reason = 'payment_cancelled'
        where paid_payment_id = old.id and ended_at is null;
    end if;
    return new;
  end if;
  if new.payment_status is distinct from 'paid' then return new; end if;

  select * into strict v_batch from public.payroll_payment_batches where id = new.payroll_batch_id;
  select * into v_row from public.payroll_accounting_confirmations
    where payroll_month = v_batch.payroll_month and user_id = new.user_id and ended_at is null for update;
  if not found then raise exception 'PAYROLL_ACCOUNTING_NOT_CONFIRMED' using errcode = '55000'; end if;
  select director_insurance_amount into strict v_director
    from public.payroll_accounting_sources where request_id = v_row.request_id;
  if v_snapshot#>>'{accountingConfirmation,id}' is distinct from v_row.id::text
     or v_snapshot#>>'{accountingConfirmation,sourceHash}' is distinct from v_row.app_source_hash
     or new.calculated_net_amount is distinct from v_row.net_amount
     or new.employee_insurance_amount is distinct from v_row.employee_insurance_amount
     or new.employer_insurance_amount is distinct from v_row.employer_insurance_amount
     or v_snapshot#>>'{employee,tax,employeePitDeductionAmount}' is distinct from v_row.employee_pit_amount::text
     or v_snapshot#>>'{employee,tax,companyPitAmount}' is distinct from v_row.company_pit_amount::text
     or v_snapshot#>>'{employee,amounts,advanceAmount}' is distinct from v_row.app_amounts->>'advanceAmount'
     or v_batch.director_insurance_amount is distinct from v_director then
    raise exception 'PAYROLL_ACCOUNTING_MISMATCH' using errcode = '55000';
  end if;
  -- The month and employee locks are held here. Contract corrections take neither, so
  -- wait for one that is still open; it re-checks paid payrolls after this commit.
  perform 1 from public.payroll_contract_versions where user_id = new.user_id order by id for share;
  if v_snapshot#>>'{accountingConfirmation,sourceState}' is distinct from payroll_payment_private.source_state(
       v_batch.payroll_month, new.user_id, payroll_payment_private.source_state_shared(v_batch.payroll_month)) then
    raise exception 'PAYROLL_ACCOUNTING_SOURCE_CHANGED' using errcode = '55000';
  end if;
  -- Only needed for this check; the stored snapshot keeps matching its calculation hash.
  new.calculation_snapshot := v_snapshot #- '{accountingConfirmation,sourceState}';
  update public.payroll_accounting_confirmations set paid_payment_id = new.id where id = v_row.id;
  return new;
end $$;
create trigger payroll_employee_payments_accounting_guard
  before insert or update of payment_status on public.payroll_employee_payments
  for each row execute function payroll_payment_private.accounting_payment_guard();

revoke all on function payroll_payment_private.accounting_payment_guard(),
  payroll_payment_private.source_state_shared(date), payroll_payment_private.source_state(date, bigint, text)
  from public, anon, authenticated, service_role;
revoke all on function public.payroll_source_states_v1(date, bigint[]),
  public.payroll_confirm_accounting_v1(uuid, text, date, jsonb, jsonb, bigint),
  public.payroll_revoke_accounting_v1(date, bigint, text, bigint) from public, anon, authenticated, service_role;
grant execute on function public.payroll_source_states_v1(date, bigint[]),
  public.payroll_confirm_accounting_v1(uuid, text, date, jsonb, jsonb, bigint),
  public.payroll_revoke_accounting_v1(date, bigint, text, bigint) to service_role;

commit;
