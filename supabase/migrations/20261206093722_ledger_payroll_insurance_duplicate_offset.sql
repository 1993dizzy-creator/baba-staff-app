-- Owner-approved duplicate recognition only. No payment, reconciliation, or month-close writes.
create function public.ledger_offset_payroll_insurance_duplicate_v1(
  p_payment_ids bigint[], p_batch_id bigint, p_evidence text, p_actor_user_id bigint
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_batch public.payroll_payment_batches%rowtype;
  v_payment public.ledger_transactions%rowtype;
  v_month date;
  v_ids bigint[];
  v_paid numeric;
  v_existing integer;
  v_id bigint;
  v_snapshot jsonb;
  v_date date;
  v_payroll_month date;
  v_cost_id bigint;
begin
  if not exists(select 1 from public.users where id=p_actor_user_id and is_active
    and app_login_enabled and lower(role::text) in ('owner','master')) then
    return jsonb_build_object('status','forbidden');
  end if;
  if length(btrim(coalesce(p_evidence,''))) not between 12 and 2000
    or coalesce(cardinality(p_payment_ids),0) not between 1 and 10 then
    raise exception 'INSURANCE_EVIDENCE_REQUIRED';
  end if;
  select array_agg(distinct id order by id) into v_ids from unnest(p_payment_ids) as ids(id) where id is not null;
  if cardinality(v_ids) is distinct from cardinality(p_payment_ids) then raise exception 'INSURANCE_INVALID_PAYMENTS'; end if;

  -- Read the lock keys first, then verify them under the same payroll -> global
  -- close -> canonical month order used by the payroll-aware close path.
  select payroll_month into v_payroll_month from public.payroll_payment_batches where id=p_batch_id;
  select min(recognition_month) into v_month from public.ledger_transactions where id=any(v_ids);
  if v_month is null or v_payroll_month is null then raise exception 'INSURANCE_PAYMENT_MISMATCH'; end if;
  perform public.payroll_lock_months_v1(array[v_month,v_payroll_month]);
  perform pg_advisory_xact_lock(hashtext('ledger_month_close_serial'));
  perform pg_advisory_xact_lock(hashtext('ledger_month_close'),hashtext(v_month::text));
  select * into v_batch from public.payroll_payment_batches where id=p_batch_id for share nowait;
  select id into v_cost_id from public.ledger_transactions
    where source_type='payroll_completed_batch' and source_key='payroll-batch:'||p_batch_id||':company-cost';
  -- Parent FOR UPDATE excludes new movement/correction references; existing
  -- movement rows are locked separately. Competing writers can be retried.
  perform 1 from public.ledger_transactions where id=any(v_ids) or id=v_cost_id order by id for update nowait;
  perform 1 from public.ledger_movements where transaction_id=any(v_ids) or transaction_id=v_cost_id order by id for share nowait;
  if v_batch.id is null or v_batch.status <> 'completed' or v_batch.insurance_remittance_total <= 0
    or v_batch.payroll_month is distinct from v_payroll_month
    or v_batch.insurance_remittance_total <> v_batch.employee_insurance_total + v_batch.employer_insurance_total + v_batch.director_insurance_amount
    or not exists (
      select 1 from public.ledger_transactions r
      where r.id=v_cost_id and r.source_type='payroll_completed_batch' and r.source_key='payroll-batch:'||p_batch_id||':company-cost'
        and r.status='confirmed' and r.type='expense_recognition' and r.economic_effect_sign=1
        and r.recognition_month=v_batch.payroll_month and r.amount=v_batch.actual_company_cost_total
        and r.source_snapshot @> jsonb_build_object('batch_id',p_batch_id,'insurance_remittance_total',v_batch.insurance_remittance_total)
        and not exists (select 1 from public.ledger_transactions c where c.correction_of_id=r.id and c.status='confirmed')
    ) then raise exception 'INSURANCE_BATCH_MISMATCH'; end if;

  select sum(t.amount) into v_paid
  from public.ledger_transactions t join public.ledger_categories c on c.id=t.category_id
  where t.id=any(v_ids) and t.status='confirmed' and t.type='expense' and t.economic_effect_sign=1
    and t.source_type <> 'ledger_correction' and t.amount > 0
    and c.kind='expense' and c.name='보험' and c.parent_id is not null
    and t.recognition_month=v_month and t.recognition_month=date_trunc('month',t.business_date)::date
    and exists (select 1 from public.ledger_movements m join public.ledger_fund_accounts f on f.id=m.fund_account_id
      where m.transaction_id=t.id and m.amount=-t.amount and f.is_business_fund and f.type='bank')
    and (select count(*) from public.ledger_movements m where m.transaction_id=t.id)=1
  having count(*)=cardinality(v_ids) and count(distinct t.recognition_month)=1;
  if v_month <= v_batch.payroll_month or v_paid is distinct from v_batch.insurance_remittance_total then
    raise exception 'INSURANCE_PAYMENT_MISMATCH';
  end if;

  -- One batch can fund one complete remittance. Existing generic offsets on
  -- these payments require review before this narrower operation can run.
  select count(*) into v_existing from public.ledger_transactions r
  where r.source_type='ledger_correction'
    and r.source_key like ('payroll-insurance-offset:'||p_batch_id||':%');
  if v_existing > 0 then
    if v_existing=cardinality(v_ids) and (
      select count(*) from public.ledger_transactions r join public.ledger_transactions t on t.id=r.correction_of_id
      where t.id=any(v_ids) and r.source_type='ledger_correction'
        and r.source_key='payroll-insurance-offset:'||p_batch_id||':'||t.id
        and r.source_snapshot @> jsonb_build_object('paymentIds',to_jsonb(v_ids),'evidence',btrim(p_evidence))
        and r.status='confirmed' and r.economic_effect_sign=-1 and r.amount=t.amount
        and r.type='expense' and r.category_id=t.category_id and r.recognition_month=v_month
        and not exists (select 1 from public.ledger_movements m where m.transaction_id=r.id)
    )=v_existing then return jsonb_build_object('status','already_offset'); end if;
    raise exception 'INSURANCE_OFFSET_CONFLICT';
  end if;

  perform public.ledger_assert_month_open_v1(v_month);
  if exists(select 1 from public.ledger_transactions r
    where r.source_type='ledger_correction' and r.status='confirmed'
      and r.recognition_month=v_batch.payroll_month and r.source_key like 'payroll_insurance_duplicate_offset:%')
    then raise exception 'INSURANCE_LEGACY_OFFSET_EXISTS'; end if;
  if exists(select 1 from public.ledger_transactions r where r.correction_of_id=any(v_ids) and r.status='confirmed')
    then raise exception 'INSURANCE_EXISTING_CORRECTION'; end if;
  v_date := (v_month + interval '1 month - 1 day')::date;
  for v_payment in select * from public.ledger_transactions where id=any(v_ids) order by id loop
    v_snapshot := jsonb_build_object('adjustmentType','payroll_insurance_duplicate','batchId',p_batch_id,
      'insuranceMonth',v_batch.payroll_month,'paymentIds',to_jsonb(v_ids),'evidence',btrim(p_evidence),
      'originalTransactionId',v_payment.id,'economicDelta',-v_payment.amount,'movementAdjustments','[]'::jsonb);
    insert into public.ledger_transactions(operation_id,type,occurred_at,business_date,recognition_month,amount,
      category_id,party_id,status,source_type,source_key,source_snapshot,source_fingerprint,source_synced_at,
      correction_of_id,memo,created_by,confirmed_by,economic_effect_sign)
    values(gen_random_uuid(),'expense',(v_date+time '03:00') at time zone 'Asia/Ho_Chi_Minh',v_date,v_month,v_payment.amount,
      v_payment.category_id,v_payment.party_id,'confirmed','ledger_correction','payroll-insurance-offset:'||p_batch_id||':'||v_payment.id,
      v_snapshot,md5(v_snapshot::text),now(),v_payment.id,btrim(p_evidence),p_actor_user_id,p_actor_user_id,-1)
    returning id into v_id;
    insert into public.ledger_audit_logs(actor_user_id,action,entity_type,entity_id,before_snapshot,after_snapshot,reason)
    values(p_actor_user_id,'correction_created','transaction',v_id,to_jsonb(v_payment),
      v_snapshot||jsonb_build_object('correctionTransactionId',v_id),btrim(p_evidence));
  end loop;
  return jsonb_build_object('status','ok','amount',v_paid,'recognitionMonth',v_month);
end
$$;
revoke all on function public.ledger_offset_payroll_insurance_duplicate_v1(bigint[],bigint,text,bigint) from public, anon, authenticated;
grant execute on function public.ledger_offset_payroll_insurance_duplicate_v1(bigint[],bigint,text,bigint) to service_role;
