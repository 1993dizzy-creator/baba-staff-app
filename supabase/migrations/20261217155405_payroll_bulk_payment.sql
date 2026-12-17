begin;

create schema payroll_payment_private;
revoke all on schema payroll_payment_private from public, anon, authenticated, service_role;

create table public.payroll_bulk_payment_requests (
  request_id uuid primary key,
  actor_id bigint not null references public.users(id),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  payroll_month date not null,
  result jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.payroll_bulk_payment_requests enable row level security;
revoke all on public.payroll_bulk_payment_requests from public, anon, authenticated, service_role;
grant select on public.payroll_bulk_payment_requests to service_role;

-- Keep the installed employee writer (including its selected-employee and
-- frozen-roster checks) as the one implementation used by both entry points.
-- Extract its existing finalization so the bulk path can invoke it once.
do $extract$
declare
  v_signature regprocedure := 'public.payroll_pay_employee_v1(date,jsonb,bigint,jsonb,text,bigint,bigint,text,date,bigint,text,jsonb,bigint)'::regprocedure;
  v_definition text := replace(pg_get_functiondef(v_signature), E'\r\n', E'\n');
  v_anchor text := '  select count(*) filter(where payment_status=''paid'')::integer into v_paid';
  v_return text := '  return jsonb_build_object(''runId'',v_run.id,''status'',v_run.status,''employee'',to_jsonb(v_employee));';
  v_finalization text;
begin
  if (length(v_definition)-length(replace(v_definition,v_anchor,''))) <> length(v_anchor)
     or (length(v_definition)-length(replace(v_definition,v_return,''))) <> length(v_return)
     or strpos(v_definition,'PAYROLL_BATCH_TARGET_MISMATCH') = 0
     or strpos(v_definition,'PAYROLL_BATCH_PREFLIGHT_FAILED') = 0
     or strpos(v_definition,v_return) <= strpos(v_definition,v_anchor)
     or (length(v_definition)-length(replace(v_definition,'  if v_paid=v_run.target_employee_count then',''))) <> length('  if v_paid=v_run.target_employee_count then')
     or (length(v_definition)-length(replace(v_definition,'p_director_insurance_amount bigint)',''))) <> length('p_director_insurance_amount bigint)')
  then raise exception 'PAYROLL_BULK_WRITER_SHAPE_MISMATCH'; end if;

  v_finalization := substring(v_definition from strpos(v_definition,v_anchor)
    for strpos(v_definition,v_return)-strpos(v_definition,v_anchor));
  execute $finish$
    create function payroll_payment_private.finish_batch(p_batch_id bigint,p_actor_user_id bigint,p_refresh_tax boolean)
    returns text language plpgsql set search_path=pg_catalog,public as $body$
    declare
      v_run public.payroll_payment_batches%rowtype;
      v_now timestamptz := now();
      v_paid integer;
      v_before jsonb;
    begin
      select * into strict v_run from public.payroll_payment_batches where id=p_batch_id for update;
  $finish$ || replace(v_finalization,'  if v_paid=v_run.target_employee_count then',$tax$
      if p_refresh_tax then
        perform public.payroll_refresh_payment_tax_totals_v1(v_run.id);
        select * into strict v_run from public.payroll_payment_batches where id=p_batch_id;
      end if;
      if v_paid=v_run.target_employee_count then
  $tax$) || $finish$
      return v_run.status;
    end $body$;
  $finish$;

  v_definition := replace(v_definition,v_finalization,$core$
  if not p_defer_totals then
    v_run.status := payroll_payment_private.finish_batch(v_run.id,p_actor_user_id,false);
  end if;
$core$);
  v_definition := replace(v_definition,'FUNCTION public.payroll_pay_employee_v1(', 'FUNCTION payroll_payment_private.record_employee(');
  v_definition := replace(v_definition,'p_director_insurance_amount bigint)',
    'p_director_insurance_amount bigint, p_defer_totals boolean)');
  execute v_definition;
end $extract$;

create or replace function public.payroll_pay_employee_v1(
  p_month date,p_targets jsonb,p_user_id bigint,p_calculation_snapshot jsonb,p_calculation_hash text,
  p_calculated_net_amount bigint,p_actual_paid_amount bigint,p_difference_reason text,p_payment_date date,
  p_actor_user_id bigint,p_engine_version text,p_common_settings_snapshot jsonb,p_director_insurance_amount bigint
) returns jsonb language sql security definer set search_path=pg_catalog,public as $$
  select payroll_payment_private.record_employee(p_month,p_targets,p_user_id,p_calculation_snapshot,p_calculation_hash,
    p_calculated_net_amount,p_actual_paid_amount,p_difference_reason,p_payment_date,p_actor_user_id,
    p_engine_version,p_common_settings_snapshot,p_director_insurance_amount,false);
$$;

create function public.payroll_pay_bulk_v1(
  p_month date, p_targets jsonb, p_payments jsonb, p_residuals jsonb, p_actor_user_id bigint,
  p_engine_version text, p_common_settings_snapshot jsonb, p_director_insurance_amount bigint,
  p_request_id uuid, p_request_hash text
) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  v_previous public.payroll_bulk_payment_requests%rowtype;
  v_dates date[];
  v_item record;
  v_primary record;
  v_group record;
  v_payment jsonb;
  v_projection jsonb;
  v_company_cost jsonb;
  v_result jsonb;
  v_status text;
  v_run_id bigint;
  v_payment_id bigint;
  v_groups jsonb := '[]';
begin
  perform public.payroll_assert_actor_v2(p_actor_user_id);
  if p_request_id is null or p_request_hash is null or p_request_hash !~ '^[0-9a-f]{64}$'
     or p_month is null or not isfinite(p_month) or p_month <> date_trunc('month',p_month)::date
     or jsonb_typeof(p_payments) is distinct from 'array'
     or jsonb_typeof(p_residuals) is distinct from 'array' then
    raise exception 'PAYROLL_INVALID_PAYMENT_REQUEST' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('payroll_bulk:' || p_request_id::text,0));
  select * into v_previous from public.payroll_bulk_payment_requests where request_id=p_request_id;
  if found then
    if v_previous.request_hash <> p_request_hash or v_previous.actor_id <> p_actor_user_id
       or v_previous.payroll_month <> p_month then
      raise exception 'PAYROLL_BULK_REQUEST_CONFLICT' using errcode='55000';
    end if;
    return v_previous.result;
  end if;

  if p_month=date '2026-10-01' then
    raise exception 'PAYROLL_SPECIAL_SETTLEMENT_COMPLETED' using errcode='55000';
  end if;
  if jsonb_array_length(p_payments) not between 1 and 250 or jsonb_array_length(p_residuals)>250
     or (select count(distinct (e->>'userId')::bigint) from jsonb_array_elements(p_payments) e)<>jsonb_array_length(p_payments)
     or exists (select 1 from jsonb_array_elements(p_payments) e
       where jsonb_typeof(e->'allocations') is distinct from 'array') then
    raise exception 'PAYROLL_INVALID_PAYMENT_REQUEST' using errcode='22023';
  end if;

  -- Every employee is paid in full. Multiple actual transfers must be distinct
  -- date/account pairs so the existing allocation uniqueness and cancellation
  -- paths apply. Group sums below are derived from these validated transfers.
  for v_item in
    select * from jsonb_to_recordset(p_payments) as x(
      "userId" bigint, "actualPaidAmount" bigint, "calculatedNetAmount" bigint,
      "calculationHash" text, "calculationSnapshot" jsonb, "differenceReason" text, allocations jsonb
    )
  loop
    if v_item."userId" is null or v_item."userId"<=0
       or v_item."actualPaidAmount" is null or v_item."actualPaidAmount"<=0
       or v_item."calculatedNetAmount" is null or v_item."calculatedNetAmount"<0
       or jsonb_typeof(v_item."calculationSnapshot") is distinct from 'object'
       or v_item."calculationSnapshot"#>>'{employee,userId}' is distinct from v_item."userId"::text
       or coalesce(v_item."calculationHash",'') !~ '^[0-9a-f]{64}$'
       or jsonb_array_length(v_item.allocations) not between 1 and 20
       or coalesce((select sum(a.amount) from jsonb_to_recordset(v_item.allocations)
         as a(amount bigint)),0) <> v_item."actualPaidAmount"
       or exists (select 1 from jsonb_to_recordset(v_item.allocations)
         as a("paymentDate" date,"fundAccountId" bigint,amount bigint)
         where a."paymentDate" is null or not isfinite(a."paymentDate")
           or a."fundAccountId" is null or a.amount is null or a.amount<=0)
       or exists (select 1 from jsonb_to_recordset(v_item.allocations)
         as a("paymentDate" date,"fundAccountId" bigint) group by a."paymentDate",a."fundAccountId" having count(*)>1)
    then raise exception 'PAYROLL_INVALID_PAYMENT_REQUEST' using errcode='22023'; end if;
  end loop;

  select array_agg(distinct a."paymentDate") into v_dates
  from jsonb_array_elements(p_payments) e
  cross join lateral jsonb_to_recordset(e->'allocations') as a("paymentDate" date);
  perform public.payroll_lock_months_v1(array[p_month] || v_dates);

  if exists (
    select 1 from jsonb_array_elements(p_payments) e
    cross join lateral jsonb_to_recordset(e->'allocations') as a("fundAccountId" bigint)
    left join public.ledger_fund_accounts f on f.id=a."fundAccountId" and f.is_active and f.code<>'card_clearing'
    where f.id is null
  ) then raise exception 'PAYROLL_FUND_ACCOUNT_INVALID' using errcode='22023'; end if;
  if exists (select 1 from unnest(v_dates) d where public.ledger_month_is_closed_v1(date_trunc('month',d)::date)) then
    raise exception 'PAYROLL_LEDGER_PROJECTION_FAILED:month_closed' using errcode='55000';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(p_residuals) as r("paymentDate" date,"fundAccountId" bigint,amount bigint,reason text)
    where r.amount is null or r.amount=0 or r.amount not between -1000 and 1000
      or nullif(btrim(r.reason),'') is null or length(r.reason)>500
      or not exists (
        select 1 from jsonb_array_elements(p_payments) e
        cross join lateral jsonb_to_recordset(e->'allocations') as a("paymentDate" date,"fundAccountId" bigint,amount bigint)
        where (a."paymentDate",a."fundAccountId")=(r."paymentDate",r."fundAccountId")
        group by a."paymentDate",a."fundAccountId" having sum(a.amount)+r.amount>0
      )
  ) or exists (
    select 1 from jsonb_to_recordset(p_residuals) as r("paymentDate" date,"fundAccountId" bigint)
    group by r."paymentDate",r."fundAccountId" having count(*)>1
  ) then raise exception 'PAYROLL_INVALID_PAYMENT_REQUEST' using errcode='22023'; end if;

  for v_item in
    select * from jsonb_to_recordset(p_payments) as x(
      "userId" bigint, "actualPaidAmount" bigint, "calculatedNetAmount" bigint,
      "calculationHash" text, "calculationSnapshot" jsonb, "differenceReason" text, allocations jsonb
    ) order by "userId"
  loop
    select "paymentDate" d,"fundAccountId" f into strict v_primary
    from jsonb_to_recordset(v_item.allocations) as a("paymentDate" date,"fundAccountId" bigint)
    order by 1,2 limit 1;
    v_payment := payroll_payment_private.record_employee(p_month,p_targets,v_item."userId",
      v_item."calculationSnapshot",v_item."calculationHash",v_item."calculatedNetAmount",v_item."actualPaidAmount",
      v_item."differenceReason",v_primary.d,p_actor_user_id,p_engine_version,p_common_settings_snapshot,
      p_director_insurance_amount,true);
    v_run_id := (v_payment->>'runId')::bigint;
    v_payment_id := (v_payment#>>'{employee,id}')::bigint;
    update public.payroll_employee_payments set fund_account_id=v_primary.f where id=v_payment_id;
    if jsonb_array_length(v_item.allocations)>1 then
      insert into public.payroll_employee_payment_allocations (
        payroll_batch_id,employee_payment_id,user_id,payment_date,fund_account_id,amount,allocation_kind,request_key,created_by
      )
      select v_run_id,v_payment_id,v_item."userId",a."paymentDate",a."fundAccountId",a.amount,
        'salary',p_request_id::text,p_actor_user_id
      from jsonb_to_recordset(v_item.allocations) as a("paymentDate" date,"fundAccountId" bigint,amount bigint)
      order by a."paymentDate",a."fundAccountId";
    end if;
  end loop;

  -- An existing group's residual remains the original audited amount. A
  -- conflicting request rolls back instead of merging independent evidence.
  if exists (
    select 1 from jsonb_to_recordset(p_residuals) as r("paymentDate" date,"fundAccountId" bigint)
    join public.payroll_payment_group_residuals old
      on old.payroll_batch_id=v_run_id and (old.payment_date,old.fund_account_id)=(r."paymentDate",r."fundAccountId")
  ) then raise exception 'PAYROLL_BULK_RESIDUAL_EXISTS' using errcode='55000'; end if;
  insert into public.payroll_payment_group_residuals(payroll_batch_id,payment_date,fund_account_id,amount,reason,request_key,created_by)
  select v_run_id,r."paymentDate",r."fundAccountId",r.amount,btrim(r.reason),p_request_id::text,p_actor_user_id
  from jsonb_to_recordset(p_residuals) as r("paymentDate" date,"fundAccountId" bigint,amount bigint,reason text);

  v_status := payroll_payment_private.finish_batch(v_run_id,p_actor_user_id,true);
  for v_group in
    select distinct a."paymentDate" d,a."fundAccountId" f
    from jsonb_array_elements(p_payments) e
    cross join lateral jsonb_to_recordset(e->'allocations') as a("paymentDate" date,"fundAccountId" bigint)
    order by 1,2
  loop
    v_projection := public.ledger_project_payroll_payment_group_v1(p_month,v_group.d,v_group.f,p_actor_user_id);
    if coalesce(v_projection->>'status','') not in ('created','rebooked','unchanged') then
      raise exception 'PAYROLL_LEDGER_PROJECTION_FAILED:%', v_projection->>'status' using errcode='55000';
    end if;
    v_groups := v_groups || jsonb_build_array(v_projection);
  end loop;
  if v_status='completed' then
    v_company_cost := public.ledger_sync_payroll_batch_company_cost_v1(v_run_id,p_actor_user_id);
    if coalesce(v_company_cost->>'status','') not in ('created','updated','unchanged','drift') then
      raise exception 'PAYROLL_COMPANY_COST_SYNC_FAILED:%', v_company_cost->>'status' using errcode='55000';
    end if;
  end if;

  v_result := jsonb_build_object('requestId',p_request_id,'runId',v_run_id,'status',v_status,
    'paidCount',jsonb_array_length(p_payments),'ledgerPaymentGroups',v_groups,'ledgerCompanyCost',v_company_cost);
  insert into public.payroll_bulk_payment_requests(request_id,actor_id,request_hash,payroll_month,result)
  values(p_request_id,p_actor_user_id,p_request_hash,p_month,v_result);
  return v_result;
end $$;

-- Keep the allocation-aware cancellation and its lock order. A residual is
-- included in batch company cost even when the cash projector clears a group,
-- so refuse an orphaned residual or a nonpositive group before changing rows.
do $cancel_residual$
declare
  v_definition text := replace(pg_get_functiondef('public.payroll_cancel_employee_payment_v3(bigint,bigint,text,bigint)'::regprocedure), E'\r\n', E'\n');
  v_anchor text := '  v_result := public.payroll_cancel_employee_payment_v2(';
  v_guard text := $guard$
  if nullif(btrim(p_reason), '') is not null
     and exists (select 1 from public.payroll_payment_batches b where b.id = p_run_id and b.status = 'paying')
     and exists (
       with residual_groups as (
         select r.id, r.payment_date, r.fund_account_id, r.amount
         from public.payroll_payment_group_residuals r
         join jsonb_array_elements(v_group_list) as touched(scope)
           on (r.payment_date, r.fund_account_id) = ((touched.scope->>'d')::date, (touched.scope->>'f')::bigint)
         where r.payroll_batch_id = p_run_id
       ), paid_lines as (
         -- Match the projector: active allocations replace the primary payment.
         select r.id residual_id, p.id payment_id, p.actual_paid_amount amount
         from residual_groups r
         join public.payroll_employee_payments p on p.payroll_batch_id = p_run_id
           and (p.payment_date, p.fund_account_id) = (r.payment_date, r.fund_account_id)
         where p.payment_status = 'paid' and p.actual_paid_amount > 0
           and not exists (select 1 from public.payroll_employee_payment_allocations a
             where a.employee_payment_id = p.id and a.status = 'active')
         union all
         select r.id, p.id, a.amount
         from residual_groups r
         join public.payroll_employee_payment_allocations a on a.payroll_batch_id = p_run_id
           and (a.payment_date, a.fund_account_id) = (r.payment_date, r.fund_account_id)
         join public.payroll_employee_payments p on p.id = a.employee_payment_id
         where a.status = 'active' and p.payment_status = 'paid'
       )
       select 1 from residual_groups r join paid_lines l on l.residual_id = r.id
       group by r.id, r.amount
       having bool_or(l.payment_id = v_payment_id)
         and (count(*) filter (where l.payment_id <> v_payment_id) = 0
           or coalesce(sum(l.amount) filter (where l.payment_id <> v_payment_id), 0) + r.amount <= 0)
     )
  then raise exception 'PAYROLL_CANCEL_RESIDUAL_CONFLICT' using errcode = '55000'; end if;

$guard$;
begin
  if length(v_definition) - length(replace(v_definition, v_anchor, '')) <> length(v_anchor)
     or strpos(v_definition, 'perform public.payroll_lock_months_v1(') = 0
     or strpos(v_definition, 'into v_group_list') = 0
     or strpos(v_definition, 'perform public.payroll_lock_months_v1(') >= strpos(v_definition, 'into v_group_list')
     or strpos(v_definition, 'into v_group_list') >= strpos(v_definition, v_anchor)
  then raise exception 'PAYROLL_CANCEL_RESIDUAL_SHAPE_MISMATCH'; end if;
  execute replace(v_definition, v_anchor, v_guard || v_anchor);
end $cancel_residual$;

revoke execute on all functions in schema payroll_payment_private from public, anon, authenticated, service_role;
revoke all on function public.payroll_pay_bulk_v1(date,jsonb,jsonb,jsonb,bigint,text,jsonb,bigint,uuid,text)
  from public, anon, authenticated, service_role;
grant execute on function public.payroll_pay_bulk_v1(date,jsonb,jsonb,jsonb,bigint,text,jsonb,bigint,uuid,text) to service_role;

commit;
