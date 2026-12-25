-- BABA-DOT-01E-F-9-B. An Liên (ledger party 27) fruit, paid in full at purchase: the amount in the
-- ledger sheet is what was paid, and a shortfall under 10,000 VND is settled without cash.
-- Additive only: three new functions, no table, trigger, existing function or row is changed.
-- The cash part is the existing ledger_pay_payables_v1; the noncash part is the existing
-- 'payable_small_difference_writeoff' ledger_correction contract read by lib/ledger/payables.ts.
begin;

-- One canonical request body, shared by the writer and the status read.
create function public.ledger_purchase_difference_payload_v1(
  p_party_id bigint, p_business_date date, p_payable_ids bigint[], p_original_amount numeric, p_paid_amount numeric,
  p_fund_account_id bigint, p_occurred_at timestamptz, p_payment_transaction_id bigint, p_basis text, p_sheet_reference text
) returns jsonb language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object('kind', 'purchase_difference_settlement', 'partyId', p_party_id, 'businessDate', p_business_date,
    'payableIds', (select jsonb_agg(id order by id) from unnest(p_payable_ids) id),
    'originalAmount', p_original_amount, 'paidAmount', p_paid_amount, 'fundAccountId', p_fund_account_id,
    'occurredAt', to_char(p_occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    'paymentTransactionId', p_payment_transaction_id, 'basis', p_basis, 'sheetReference', btrim(p_sheet_reference));
$$;

-- p_payable_ids: every payable of that purchase day that still has a balance.
-- p_payment_transaction_id null: record the actual payment and settle the shortfall together.
-- p_payment_transaction_id set: that payment is already recorded; only the shortfall is settled.
create function public.ledger_settle_purchase_difference_v1(
  p_request_id uuid, p_party_id bigint, p_business_date date, p_payable_ids bigint[],
  p_original_amount numeric, p_paid_amount numeric, p_fund_account_id bigint, p_occurred_at timestamptz,
  p_payment_transaction_id bigint, p_basis text, p_sheet_reference text, p_actor_user_id bigint
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  c_party constant bigint := 27;      -- An Liên
  c_category constant bigint := 34;   -- 과일
  c_limit constant numeric := 10000;  -- exclusive, for the whole purchase day
  v_role text; v_payload jsonb; v_existing public.ledger_payable_payment_requests%rowtype;
  v_status text; v_result jsonb; v_payment public.ledger_transactions%rowtype; v_payment_id bigint;
  v_month date := date_trunc('month', p_business_date)::date;
  v_difference numeric(16,3) := p_original_amount - p_paid_amount;
  v_ids bigint[]; v_covered bigint[]; v_target bigint; v_target_amount numeric; v_allocations jsonb;
  v_row record; v_snapshot jsonb; v_writeoff_id bigint; v_writeoffs jsonb := '[]'; v_written numeric := 0;
  v_memo text;
begin
  select lower(role::text) into v_role from public.users
    where id = p_actor_user_id and is_active = true and app_login_enabled = true;
  if coalesce(v_role, '') not in ('owner', 'master') then return jsonb_build_object('status', 'forbidden'); end if;
  if p_request_id is null then return jsonb_build_object('status', 'idempotency_key_required'); end if;
  if p_party_id is null or p_business_date is null or not isfinite(p_business_date) or p_fund_account_id is null
    or coalesce(array_ndims(p_payable_ids), 0) <> 1 or array_position(p_payable_ids, null) is not null
    or (select count(distinct id) from unnest(p_payable_ids) id) <> cardinality(p_payable_ids)
    or p_original_amount is null or p_paid_amount is null
    or p_original_amount::text in ('NaN', 'Infinity', '-Infinity') or p_paid_amount::text in ('NaN', 'Infinity', '-Infinity')
    or p_original_amount <= 0 or p_paid_amount <= 0
    or round(p_original_amount, 3) <> p_original_amount or round(p_paid_amount, 3) <> p_paid_amount
    or (p_payment_transaction_id is null) <> (p_occurred_at is not null) or not isfinite(coalesce(p_occurred_at, now()))
    or p_basis is null or p_basis not in ('prepaid', 'same_day_final')
    or nullif(btrim(p_sheet_reference), '') is null or length(btrim(p_sheet_reference)) > 200 then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  v_payload := public.ledger_purchase_difference_payload_v1(p_party_id, p_business_date, p_payable_ids, p_original_amount,
    p_paid_amount, p_fund_account_id, p_occurred_at, p_payment_transaction_id, p_basis, p_sheet_reference);

  -- Same request table and request lock as ledger_pay_payables_v2: one key, one meaning.
  perform pg_advisory_xact_lock(hashtextextended('ledger-payable-request:' || p_request_id::text, 0));
  select * into v_existing from public.ledger_payable_payment_requests where request_id = p_request_id;
  if found then
    if v_existing.actor_user_id <> p_actor_user_id or v_existing.request_payload <> v_payload then
      return jsonb_build_object('status', 'idempotency_conflict');
    end if;
    if v_existing.completed_at is null or nullif(v_existing.result->>'status', '') is null then
      return jsonb_build_object('status', 'idempotency_state_invalid');
    end if;
    return v_existing.result;
  end if;

  -- The month close lock of ledger_close_month_v1, then the party lock shared with ordinary payments.
  perform pg_advisory_xact_lock(hashtext('ledger_month_close'), hashtext(v_month::text));
  perform pg_advisory_xact_lock(hashtextextended('ledger-payable-party:' || p_party_id::text, 0));
  insert into public.ledger_payable_payment_requests(request_id, actor_user_id, request_payload)
    values (p_request_id, p_actor_user_id, v_payload);

  <<checks>>
  begin
    v_status := 'party_not_eligible';
    exit checks when p_party_id <> c_party
      or not exists (select 1 from public.ledger_parties where id = p_party_id and is_active);
    v_status := 'month_closed';
    exit checks when public.ledger_month_is_closed_v1(v_month);
    v_status := 'business_date_mismatch';
    exit checks when p_business_date > ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date
      or (p_occurred_at is not null
        and ((p_occurred_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date <> p_business_date);
    v_status := 'overpaid';
    exit checks when v_difference < 0;
    v_status := 'no_difference';
    exit checks when v_difference = 0;
    v_status := 'difference_limit_exceeded';
    exit checks when v_difference >= c_limit;
    v_status := 'invalid_account';
    exit checks when not exists (select 1 from public.ledger_fund_accounts where id = p_fund_account_id and is_active
      and is_business_fund and type <> 'card_clearing' and active_from <= p_business_date
      and (active_to is null or active_to >= p_business_date));
    -- One noncash settlement per purchase day, so the limit cannot be used up twice by splitting.
    v_status := 'already_settled';
    exit checks when exists (select 1 from public.ledger_transactions t where t.party_id = p_party_id
      and t.business_date = p_business_date and t.source_type = 'ledger_correction'
      and t.source_snapshot->>'adjustmentType' = 'payable_small_difference_writeoff');

    -- Lock the day's payables in id order (the order ledger_pay_payables_v1 uses), then read them.
    perform 1 from public.ledger_payables p where p.party_id = p_party_id and p.expense_transaction_id in (
      select t.id from public.ledger_transactions t where t.party_id = p_party_id and t.business_date = p_business_date
    ) order by p.id for update;
    -- Every receipt of the day with a balance must be in the request: nothing unpaid is left out.
    select array_agg(d.id order by d.id) into v_ids from (
      select p.id from public.ledger_payables p join public.ledger_transactions t on t.id = p.expense_transaction_id
        left join public.ledger_payable_allocations a on a.payable_id = p.id
      where p.party_id = p_party_id and p.status <> 'cancelled' and t.business_date = p_business_date
      group by p.id having p.original_amount > coalesce(sum(a.allocated_amount), 0)) d;
    v_status := 'payables_changed';
    exit checks when v_ids is distinct from (select array_agg(id order by id) from unnest(p_payable_ids) id);

    if p_payment_transaction_id is null then
      -- A recorded payment on any of them means this could be the same cash again.
      v_status := 'existing_payment_found';
      exit checks when exists (select 1 from public.ledger_payable_allocations where payable_id = any(v_ids));
      v_covered := v_ids;
    else
      v_status := 'payment_mismatch';
      select * into v_payment from public.ledger_transactions where id = p_payment_transaction_id for update;
      exit checks when v_payment.id is null or v_payment.type <> 'payable_payment' or v_payment.status <> 'confirmed'
        or v_payment.source_type <> 'manual' or v_payment.party_id is distinct from p_party_id
        or v_payment.business_date <> p_business_date or v_payment.amount <> p_paid_amount
        or v_payment.source_snapshot->'prepayment' = 'true'::jsonb
        or (select count(*) <> 1 or count(*) filter (where fund_account_id = p_fund_account_id and amount = -p_paid_amount) <> 1
              from public.ledger_movements where transaction_id = v_payment.id)
        or (select coalesce(sum(allocated_amount), 0) from public.ledger_payable_allocations
              where payment_transaction_id = v_payment.id) <> p_paid_amount;
      select array_agg(payable_id order by payable_id) into v_covered
        from public.ledger_payable_allocations where payment_transaction_id = v_payment.id;
      exit checks when not v_ids <@ v_covered or exists (select 1 from public.ledger_payable_allocations
        where payable_id = any(v_covered) and payment_transaction_id <> v_payment.id);
      v_payment_id := v_payment.id;
    end if;

    -- Only an unmodified fruit receipt of this party and day that awaits payment confirmation.
    -- A postpaid (credit) purchase never carries paymentVerification = pending.
    v_status := 'purchase_not_eligible';
    exit checks when exists (select 1 from public.ledger_payables p join public.ledger_transactions t on t.id = p.expense_transaction_id
      where p.id = any(v_covered) and (p.party_id = p_party_id and p.status <> 'cancelled' and p.due_date is null
        and t.party_id = p_party_id and t.type = 'expense' and t.status = 'confirmed' and t.economic_effect_sign = 1
        and t.source_type in ('inventory_purchase_candidate', 'inventory_purchase_rebook')
        and t.category_id = c_category and t.business_date = p_business_date and t.recognition_month = v_month
        and t.amount = p.original_amount and t.source_snapshot->>'paymentVerification' = 'pending') is not true);
    v_status := 'original_amount_mismatch';
    exit checks when (select sum(original_amount) from public.ledger_payables where id = any(v_covered)) <> p_original_amount;

    if p_payment_transaction_id is null then
      -- The shortfall sits on the largest receipt, so every receipt keeps a real cash payment.
      select id, original_amount into v_target, v_target_amount from public.ledger_payables
        where id = any(v_ids) order by original_amount desc, id desc limit 1;
      v_status := 'difference_exceeds_receipt';
      exit checks when v_target_amount <= v_difference;
      select jsonb_agg(jsonb_build_object('payableId', id, 'allocatedAmount',
          original_amount - case when id = v_target then v_difference else 0 end) order by id)
        into v_allocations from public.ledger_payables where id = any(v_ids);
      v_result := public.ledger_pay_payables_v1(p_party_id, p_fund_account_id, p_occurred_at, p_paid_amount, v_allocations,
        'F-9-B ' || btrim(p_sheet_reference), p_actor_user_id);
      v_status := coalesce(v_result->>'status', 'payment_failed');
      exit checks when v_status <> 'paid';
      v_payment_id := (v_result->>'paymentTransactionId')::bigint;
      select * into v_payment from public.ledger_transactions where id = v_payment_id;
    end if;
    v_status := null;
  end checks;

  if v_status is not null then
    -- Nothing but this refusal was written.
    v_result := jsonb_build_object('status', v_status);
    update public.ledger_payable_payment_requests set result = v_result, completed_at = now() where request_id = p_request_id;
    return v_result;
  end if;

  v_memo := 'F-9-B 선불 매입 소액 차액 비현금 정산 · ' || btrim(p_sheet_reference) || ' · 지급 #' || v_payment_id;
  for v_row in
    select p.id, p.original_amount, p.status, p.expense_transaction_id, coalesce(sum(a.allocated_amount), 0) as paid
    from public.ledger_payables p left join public.ledger_payable_allocations a on a.payable_id = p.id
    where p.id = any(v_ids) group by p.id having p.original_amount > coalesce(sum(a.allocated_amount), 0) order by p.id
  loop
    v_snapshot := jsonb_build_object('policy', 'BABA-DOT-01E-F-9-B Owner 2026-12-25', 'adjustmentType', 'payable_small_difference_writeoff',
      'nonCash', true, 'cashMovementAmount', 0, 'payableId', v_row.id, 'originalTransactionId', v_row.expense_transaction_id,
      'originalAmount', v_row.original_amount, 'writeoffAmount', v_row.original_amount - v_row.paid, 'actualPaidAmount', v_row.paid,
      'paymentTransactionId', v_payment_id, 'settlementBasis', p_basis, 'sheetReference', btrim(p_sheet_reference),
      'settlementRequestId', p_request_id, 'settlementOriginalAmount', p_original_amount,
      'settlementPaidAmount', p_paid_amount, 'settlementDifference', v_difference);
    insert into public.ledger_transactions(operation_id, type, occurred_at, business_date, recognition_month, amount,
      economic_effect_sign, category_id, party_id, status, source_type, source_key, source_snapshot, source_fingerprint,
      source_synced_at, memo, created_by, confirmed_by)
    values (p_request_id, 'expense', v_payment.occurred_at, p_business_date, v_month, v_row.original_amount - v_row.paid,
      -1, c_category, p_party_id, 'confirmed', 'ledger_correction',
      'payable-small-diff:' || to_char(p_business_date, 'YYYY-MM') || ':' || v_row.id, v_snapshot, md5(v_snapshot::text),
      now(), v_memo, p_actor_user_id, p_actor_user_id) returning id into v_writeoff_id;
    insert into public.ledger_payable_allocations(payable_id, payment_transaction_id, allocated_amount)
      values (v_row.id, v_writeoff_id, v_row.original_amount - v_row.paid);
    update public.ledger_payables set status = 'paid', updated_at = now() where id = v_row.id;
    insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, before_snapshot, after_snapshot, reason)
    values (p_actor_user_id, 'payable_small_difference_settled', 'transaction', v_writeoff_id,
      jsonb_build_object('payableId', v_row.id, 'status', v_row.status, 'outstanding', v_row.original_amount - v_row.paid),
      v_snapshot || jsonb_build_object('writeoffTransactionId', v_writeoff_id, 'status', 'paid', 'outstanding', 0), v_memo);
    v_written := v_written + v_row.original_amount - v_row.paid;
    v_writeoffs := v_writeoffs || jsonb_build_object('payableId', v_row.id, 'transactionId', v_writeoff_id, 'amount', v_row.original_amount - v_row.paid);
  end loop;
  -- Payment, writeoff, status, audit and request commit together or not at all.
  if v_written <> v_difference then raise exception using errcode = 'P0001', message = 'PURCHASE_DIFFERENCE_NOT_BALANCED'; end if;

  v_result := jsonb_build_object('status', 'settled', 'paymentTransactionId', v_payment_id, 'paymentCreated', p_payment_transaction_id is null,
    'originalAmount', p_original_amount, 'paidAmount', p_paid_amount, 'differenceAmount', v_difference, 'remainingAmount', 0, 'writeoffs', v_writeoffs);
  -- payment_transaction_id is unique: an existing payment stays with the request that recorded it.
  update public.ledger_payable_payment_requests set result = v_result, completed_at = now(),
    payment_transaction_id = case when p_payment_transaction_id is null then v_payment_id end where request_id = p_request_id;
  return v_result;
end $$;

-- Read back one settlement after an unknown outcome. "unconfirmed" never means "not recorded".
create function public.ledger_purchase_difference_settlement_status_v1(
  p_request_id uuid, p_party_id bigint, p_business_date date, p_payable_ids bigint[],
  p_original_amount numeric, p_paid_amount numeric, p_fund_account_id bigint, p_occurred_at timestamptz,
  p_payment_transaction_id bigint, p_basis text, p_sheet_reference text, p_actor_user_id bigint
) returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  v_request public.ledger_payable_payment_requests%rowtype; v_payment_id bigint;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id and is_active and app_login_enabled
    and lower(role::text) in ('owner', 'master')) then return '{"status":"forbidden"}'; end if;
  select * into v_request from public.ledger_payable_payment_requests
    where request_id = p_request_id and actor_user_id = p_actor_user_id and completed_at is not null
      and request_payload = public.ledger_purchase_difference_payload_v1(p_party_id, p_business_date, p_payable_ids,
        p_original_amount, p_paid_amount, p_fund_account_id, p_occurred_at, p_payment_transaction_id, p_basis, p_sheet_reference);
  if not found then return '{"status":"unconfirmed"}'; end if;
  if v_request.result->>'status' is distinct from 'settled' then
    return jsonb_build_object('status', 'rejected', 'reason', v_request.result->>'status');
  end if;
  v_payment_id := (v_request.result->>'paymentTransactionId')::bigint;
  -- The recorded result is not trusted alone: check the payment, the writeoffs and the balances.
  if not exists (select 1 from public.ledger_transactions t where t.id = v_payment_id and t.type = 'payable_payment'
      and t.status = 'confirmed' and t.party_id = p_party_id and t.amount = p_paid_amount and t.business_date = p_business_date
      and (select count(*) = 1 and bool_and(m.fund_account_id = p_fund_account_id and m.amount = -p_paid_amount)
        from public.ledger_movements m where m.transaction_id = t.id))
    or (select coalesce(sum(t.amount), 0) from jsonb_array_elements(v_request.result->'writeoffs') w
      join public.ledger_transactions t on t.id = (w->>'transactionId')::bigint and t.status = 'confirmed'
        and t.source_type = 'ledger_correction' and t.economic_effect_sign = -1 and t.source_snapshot->>'settlementRequestId' = p_request_id::text
      join public.ledger_payable_allocations a on a.payment_transaction_id = t.id and a.payable_id = (w->>'payableId')::bigint
        and a.allocated_amount = t.amount
      where not exists (select 1 from public.ledger_movements m where m.transaction_id = t.id)
        and exists (select 1 from public.ledger_audit_logs l where l.entity_type = 'transaction' and l.entity_id = t.id
          and l.action = 'payable_small_difference_settled')) <> p_original_amount - p_paid_amount
    or exists (select 1 from public.ledger_payables p where p.id = any(p_payable_ids) and (p.status <> 'paid' or p.original_amount <>
      (select coalesce(sum(a.allocated_amount), 0) from public.ledger_payable_allocations a where a.payable_id = p.id))) then
    return '{"status":"unconfirmed"}';
  end if;
  return jsonb_build_object('status', 'completed', 'result', v_request.result);
end $$;

revoke all on function public.ledger_purchase_difference_payload_v1(bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text)
  from public, anon, authenticated, service_role;
revoke all on function public.ledger_settle_purchase_difference_v1(uuid,bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text,bigint)
  from public, anon, authenticated;
revoke all on function public.ledger_purchase_difference_settlement_status_v1(uuid,bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text,bigint)
  from public, anon, authenticated;
grant execute on function public.ledger_settle_purchase_difference_v1(uuid,bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text,bigint)
  to service_role;
grant execute on function public.ledger_purchase_difference_settlement_status_v1(uuid,bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text,bigint)
  to service_role;
commit;
