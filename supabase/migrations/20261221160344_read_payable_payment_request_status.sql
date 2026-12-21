begin;

-- Read back a single fixed payment with explicit allocations. A missing or
-- unverified record never proves that it is safe to submit a payment again.
create function public.ledger_payable_payment_request_status_v1(
  p_request_id uuid,
  p_party_id bigint,
  p_fund_account_id bigint,
  p_occurred_at timestamptz,
  p_amount numeric,
  p_allocations jsonb,
  p_memo text,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog
as $$
declare
  v_unknown constant jsonb := '{"status":"unconfirmed"}';
  v_memo text := nullif(btrim(p_memo), '');
  v_allocations jsonb;
  v_payload jsonb;
  v_request public.ledger_payable_payment_requests%rowtype;
  v_payment_id bigint;
  v_rejection text;
begin
  if not exists (
    select 1 from public.users
    where id = p_actor_user_id and is_active and app_login_enabled and lower(role::text) in ('owner', 'master')
  ) then
    return '{"status":"forbidden"}';
  end if;

  if p_request_id is null or p_party_id is null or p_fund_account_id is null
    or p_occurred_at is null or not isfinite(p_occurred_at)
    or p_amount is null or p_amount <= 0 or p_amount::text in ('NaN', 'Infinity', '-Infinity')
    or round(p_amount, 3) <> p_amount
    or jsonb_typeof(p_allocations) is distinct from 'array' then
    return v_unknown;
  end if;

  -- Match V2's numeric casts, nullable/trimmed memo, UTC microseconds and
  -- allocation ordering. The fixed-UUID screens always send explicit rows.
  begin
    if jsonb_array_length(p_allocations) = 0 or exists (
      select 1 from jsonb_array_elements(p_allocations) as a(item)
      where jsonb_typeof(item) <> 'object'
        or not (item ? 'payableId' and item ? 'allocatedAmount')
        or (item - 'payableId' - 'allocatedAmount') <> '{}'::jsonb
        or (item->>'payableId')::bigint is null
        or (item->>'allocatedAmount')::numeric is null
        or (item->>'allocatedAmount')::numeric <= 0
        or (item->>'allocatedAmount') in ('NaN', 'Infinity', '-Infinity')
        or round((item->>'allocatedAmount')::numeric, 3) <> (item->>'allocatedAmount')::numeric
    ) then
      return v_unknown;
    end if;

    select jsonb_agg(
      jsonb_build_object('payableId', (item->>'payableId')::bigint, 'allocatedAmount', (item->>'allocatedAmount')::numeric)
      order by (item->>'payableId')::bigint
    )
    into v_allocations
    from jsonb_array_elements(p_allocations) as a(item);
  exception when invalid_text_representation or numeric_value_out_of_range or invalid_parameter_value then
    return v_unknown;
  end;

  v_payload := jsonb_build_object(
    'partyId', p_party_id, 'fundAccountId', p_fund_account_id,
    'occurredAt', to_char(p_occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    'amount', p_amount, 'allocations', v_allocations, 'memo', v_memo
  );
  select * into v_request
  from public.ledger_payable_payment_requests
  where request_id = p_request_id and actor_user_id = p_actor_user_id and request_payload = v_payload;
  if not found or v_request.completed_at is null or not isfinite(v_request.completed_at)
    or v_request.completed_at < v_request.created_at or jsonb_typeof(v_request.result) is distinct from 'object' then
    return v_unknown;
  end if;

  v_payment_id := v_request.payment_transaction_id;
  v_rejection := v_request.result->>'status';
  if v_payment_id is null and v_rejection in (
    'invalid_amount', 'invalid_party', 'invalid_account', 'invalid_allocations', 'duplicate_payable',
    'payable_party_mismatch', 'invalid_allocation', 'allocation_sum_mismatch', 'amount_exceeds_outstanding'
  ) and v_request.result = jsonb_build_object('status', v_rejection) then
    -- A stored refusal is terminal for this key in V2, not a retry permit.
    return '{"status":"rejected"}';
  end if;

  if v_payment_id is null or v_request.result->>'status' is distinct from 'paid'
    or v_request.result->'paymentTransactionId' is distinct from to_jsonb(v_payment_id)
    or v_request.result->'amount' is distinct from to_jsonb(p_amount)
    or v_request.result->'allocations' is distinct from v_allocations then
    return v_unknown;
  end if;

  -- Postflight uses one MVCC snapshot. Check the actual transaction and its
  -- linked rows rather than trusting the request table's recorded result.
  if not exists (
    select 1 from public.ledger_transactions
    where id = v_payment_id and type = 'payable_payment' and status = 'confirmed'
      and source_type = 'manual' and source_snapshot->>'allocationMode' = 'custom'
      and party_id = p_party_id and amount = p_amount and occurred_at = p_occurred_at
      and business_date = ((p_occurred_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date
      and created_by = p_actor_user_id and confirmed_by = p_actor_user_id
      and memo is not distinct from v_memo
  ) or not (
    select count(*) = 1 and count(*) filter (where fund_account_id = p_fund_account_id and amount = -p_amount) = 1
    from public.ledger_movements where transaction_id = v_payment_id
  ) or not (
    select coalesce(sum(a.allocated_amount) = p_amount
      and bool_and(p.party_id = p_party_id and p.status <> 'cancelled')
      and jsonb_agg(jsonb_build_object('payableId', a.payable_id, 'allocatedAmount', a.allocated_amount)
                    order by a.payable_id) = v_allocations, false)
    from public.ledger_payable_allocations a
    join public.ledger_payables p on p.id = a.payable_id
    where a.payment_transaction_id = v_payment_id
  ) or not (
    select count(*) = 1 and count(*) filter (
      where actor_user_id = p_actor_user_id and reason is not distinct from v_memo
        and after_snapshot @> jsonb_build_object(
          'paymentTransactionId', v_payment_id, 'partyId', p_party_id, 'amount', p_amount, 'fundAccountId', p_fund_account_id
        )
        and after_snapshot->'allocations' = v_allocations
    ) = 1
    from public.ledger_audit_logs
    where entity_type = 'transaction' and entity_id = v_payment_id and action = 'payable_payment_created'
  ) then
    return v_unknown;
  end if;

  return jsonb_build_object('status', 'completed', 'paymentTransactionId', v_payment_id::text);
end;
$$;

revoke all on function public.ledger_payable_payment_request_status_v1(uuid,bigint,bigint,timestamptz,numeric,jsonb,text,bigint)
  from public, anon, authenticated;
grant execute on function public.ledger_payable_payment_request_status_v1(uuid,bigint,bigint,timestamptz,numeric,jsonb,text,bigint)
  to service_role;

commit;
