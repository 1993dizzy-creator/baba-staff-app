begin;

create function public.ledger_create_fixed_pos_cash_adjustment_v1(
  p_occurred_at timestamptz, p_amount numeric, p_from_account_id bigint, p_to_account_id bigint,
  p_memo text, p_reason text, p_actor_user_id bigint, p_source_key text
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public
as $$
declare
  v_date date;
  v_cash_id bigint;
  v_key text;
  v_legacy_prefix text;
  v_total numeric := 0;
  v_previous record;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id and is_active and app_login_enabled
                 and lower(role::text) in ('owner', 'master')) then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_occurred_at is null or not isfinite(p_occurred_at) or p_amount is null
     or p_amount <= 0 or p_amount <> trunc(p_amount) then
    return jsonb_build_object('status', 'invalid_pos_cash_adjustment');
  end if;
  if p_amount > 1000 then
    return jsonb_build_object('status', 'pos_cash_daily_limit');
  end if;

  v_date := ((p_occurred_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date;
  select id into v_cash_id from public.ledger_fund_accounts
    where code = 'store_cash' and type = 'cash' and is_active;
  v_key := 'pos-balance:' || to_char(v_date, 'YYYY-MM-DD') || ':' || v_cash_id || ':daily-close';
  v_legacy_prefix := 'sheet-recon:' || to_char(v_date, 'YYYY-MM-DD') || ':pos-cash:';
  if v_cash_id is null or p_source_key is distinct from v_key or
     ((p_from_account_id is null) = (p_to_account_id is null)) or
     coalesce(p_from_account_id, p_to_account_id) is distinct from v_cash_id then
    return jsonb_build_object('status', 'invalid_pos_cash_adjustment');
  end if;

  -- Use the POS close lock order. The same lock serializes this read and the existing
  -- manual insert for competing verifications of the same daily cash aggregate.
  perform pg_advisory_xact_lock(hashtext('ledger_month_close:' || to_char(v_date, 'YYYY-MM')));
  perform pg_advisory_xact_lock(hashtext('pos_sales_business_day_close:' || v_date::text));
  if public.ledger_month_is_closed_v1(v_date) then
    return jsonb_build_object('status', 'month_closed');
  end if;
  if not exists (select 1 from public.pos_sales_business_day_closures where business_date = v_date) then
    return jsonb_build_object('status', 'pos_cash_close_missing');
  end if;

  for v_previous in
    select t.id, t.source_key, t.amount, t.status, t.correction_of_id, t.economic_effect_sign, t.confirmed_by,
      m.move_count, m.cash_count, m.cash_amount
    from public.ledger_transactions t
    cross join lateral (
      select count(*) as move_count, count(*) filter (where fund_account_id = v_cash_id) as cash_count,
        sum(amount) filter (where fund_account_id = v_cash_id) as cash_amount
      from public.ledger_movements where transaction_id = t.id
    ) m
    where t.business_date = v_date and t.type = 'balance_adjustment' and t.source_type = 'manual'
      and (m.cash_count > 0 or m.move_count = 0 or t.source_key ilike 'pos-balance:%'
        or t.source_key ilike 'sheet-recon:%:pos-cash:%:balance-v1')
  loop
    -- Legacy keys encode whole VND without the stored numeric(16,3) scale.
    if (v_previous.source_key is distinct from v_key and
        (v_previous.amount <> trunc(v_previous.amount)
         or v_previous.source_key is distinct from (v_legacy_prefix || trim_scale(v_previous.amount) || ':balance-v1')))
       or v_previous.status <> 'confirmed' or v_previous.correction_of_id is not null or v_previous.economic_effect_sign <> 1
       or v_previous.move_count <> 1 or v_previous.cash_count <> 1
       or abs(v_previous.cash_amount) is distinct from v_previous.amount
       or not exists (select 1 from public.ledger_audit_logs
                      where entity_type = 'transaction' and entity_id = v_previous.id
                        and action = 'created' and actor_user_id = v_previous.confirmed_by)
       or exists (select 1 from public.ledger_transactions where correction_of_id = v_previous.id and status = 'confirmed') then
      return jsonb_build_object('status', 'pos_cash_history_unclear');
    end if;
    if v_previous.source_key = v_key then
      return jsonb_build_object('status', 'duplicate_source');
    end if;
    v_total := v_total + abs(v_previous.cash_amount);
  end loop;
  if v_total + p_amount > 1000 then
    return jsonb_build_object('status', 'pos_cash_daily_limit');
  end if;

  return public.ledger_create_manual_transaction_v1(
    'balance_adjustment', p_occurred_at, null, p_amount, null, null,
    p_from_account_id, p_to_account_id, p_memo, p_reason, p_actor_user_id, v_key);
end;
$$;

revoke all on function public.ledger_create_fixed_pos_cash_adjustment_v1(timestamptz,numeric,bigint,bigint,text,text,bigint,text)
  from public, anon, authenticated;
grant execute on function public.ledger_create_fixed_pos_cash_adjustment_v1(timestamptz,numeric,bigint,bigint,text,text,bigint,text)
  to service_role;

commit;
