-- BABA-NOTIFICATION-11-B3-B-FIX-03: a confirmation is stored only while the confirmations it replaces or sends back
-- are still the ones its sender saw, compared under the existing month lock. The function gets one more argument:
-- an application that sends it cannot save through the old function, and one that does not send it cannot save
-- through the new one. No table, stored row, other function or payment rule changes.
begin;

do $check$
begin
  if (select md5(replace(prosrc, E'\r', '')) from pg_proc
      where oid = to_regprocedure('public.payroll_confirm_accounting_v1(uuid, text, date, jsonb, jsonb, bigint)'))
     is distinct from '4041f1b12ee0f95a9022ecd9f5fbb2a4' then
    raise exception 'PAYROLL_CONFIRM_ACCOUNTING_BASELINE_CHANGED';
  end if;
end $check$;

drop function public.payroll_confirm_accounting_v1(uuid, text, date, jsonb, jsonb, bigint);
create function public.payroll_confirm_accounting_v1(
  p_request_id uuid, p_request_hash text, p_month date, p_source jsonb, p_rows jsonb, p_actor_user_id bigint,
  p_confirmation_bases jsonb default null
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
  -- A caller that does not say which confirmations it saw can still read a stored result back, but saves nothing new.
  if p_confirmation_bases is null then
    raise exception 'PAYROLL_ACCOUNTING_REFRESH_REQUIRED' using errcode = '55000';
  end if;
  if jsonb_typeof(p_confirmation_bases) <> 'array' or exists (
      select 1 from jsonb_array_elements(p_confirmation_bases) b
      where jsonb_typeof(b) <> 'string' or b #>> '{}' !~ '^[1-9][0-9]{0,14}:(none|[1-9][0-9]{0,17}:[a-z_]+)$') then
    raise exception 'PAYROLL_ACCOUNTING_INVALID' using errcode = '22023';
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
  -- Every confirmation, revocation, payment and cancellation holds the month lock taken above, so this state cannot
  -- change before the commit. The newest history row of an employee and how it ended identify the state completely:
  -- confirming adds a row and ending one is final, so confirmed-then-revoked is not the same as never confirmed.
  if exists (select 1 from unnest(v_users) u where not exists (
        select 1 from jsonb_array_elements_text(p_confirmation_bases) b where split_part(b, ':', 1) = u::text))
     or exists (select 1 from jsonb_array_elements_text(p_confirmation_bases) b
        left join lateral (select c.id, case when c.ended_at is not null then c.end_reason
            when c.paid_payment_id is not null then 'paid' else 'active' end state
          from public.payroll_accounting_confirmations c
          where c.payroll_month = p_month and c.user_id = split_part(b, ':', 1)::bigint
          order by c.id desc limit 1) latest on true
        where b <> split_part(b, ':', 1) || coalesce(':' || latest.id || ':' || latest.state, ':none')) then
    raise exception 'PAYROLL_ACCOUNTING_CONFIRMATION_CHANGED' using errcode = '55000';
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
      -- Only confirmations the caller named may be ended with the old version.
      if exists (select 1 from public.payroll_accounting_confirmations c
          join public.payroll_accounting_sources s on s.request_id = c.request_id
          where lower(s.source_id) = lower(v_source_id) and c.payroll_month = p_month and c.basis = 'statement'
            and c.ended_at is null and c.paid_payment_id is null and c.user_id <> all(v_users)
            and not exists (select 1 from jsonb_array_elements_text(p_confirmation_bases) b
              where split_part(b, ':', 1) = c.user_id::text)) then
        raise exception 'PAYROLL_ACCOUNTING_CONFIRMATION_CHANGED' using errcode = '55000';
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

revoke all on function public.payroll_confirm_accounting_v1(uuid, text, date, jsonb, jsonb, bigint, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.payroll_confirm_accounting_v1(uuid, text, date, jsonb, jsonb, bigint, jsonb)
  to service_role;

notify pgrst, 'reload schema';

commit;
