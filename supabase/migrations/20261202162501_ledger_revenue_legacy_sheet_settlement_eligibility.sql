-- Owner-approved legacy settlement: November 6, sheet row 106.
begin;

create function ledger_revenue_private.verified_november_row106(p_tx public.ledger_transactions)
returns boolean language plpgsql stable set search_path = pg_catalog as $$
declare
  v_transfer public.ledger_transactions;
  v_accounts jsonb;
  v_receipt_id bigint;
begin
  if p_tx.type <> 'balance_adjustment' or p_tx.business_date <> date '2026-11-06'
    or p_tx.amount <> 1917600 or p_tx.recognition_month is not null or p_tx.category_id is not null
    or p_tx.source_snapshot is distinct from '{}'::jsonb or p_tx.display_snapshot is distinct from '{}'::jsonb
  then return false; end if;

  -- The residual is already a single incoming Cho movement. The paired
  -- cash-to-Cho transfer remains an existing payment-route correction.
  if not exists (
    select 1 from public.ledger_fund_accounts a
    where a.code = 'cho_personal_custody' and a.type = 'personal_custody'
      and a.id = (ledger_revenue_private.movement(p_tx.id, p_tx.amount)->>'accountId')::bigint
  ) then return false; end if;

  select t.* into v_transfer from public.ledger_transactions t
  where t.source_type = 'manual' and t.source_key = 'sheet:2026-11:row106:cash-to-cho:1382400';
  if not found or v_transfer.type <> 'transfer' or v_transfer.status <> 'confirmed'
    or v_transfer.business_date <> p_tx.business_date or v_transfer.amount <> 1382400
    or v_transfer.economic_effect_sign <> 1 or v_transfer.recognition_month is not null or v_transfer.category_id is not null
    or v_transfer.source_snapshot is distinct from '{}'::jsonb or v_transfer.display_snapshot is distinct from '{}'::jsonb
    or public.ledger_manual_transaction_blocker_v1(v_transfer) is not null then return false; end if;

  v_accounts := public.ledger_manual_transaction_accounts_v1(v_transfer);
  if not exists (
    select 1 from public.ledger_fund_accounts f, public.ledger_fund_accounts t
    where f.id = (v_accounts->>'from')::bigint and f.code = 'store_cash' and f.type = 'cash' and f.is_business_fund
      and t.id = (v_accounts->>'to')::bigint and t.code = 'cho_personal_custody' and t.type = 'personal_custody' and t.is_business_fund
  ) then return false; end if;

  if exists (
    select 1 from (values (p_tx), (v_transfer)) as source(tx)
    where not exists (
      select 1 from public.ledger_audit_logs a
      where a.entity_type = 'transaction' and a.entity_id = (source.tx).id and a.action = 'created'
        and nullif(btrim(a.reason), '') is not null
        and a.after_snapshot @> jsonb_build_object(
          'id', (source.tx).id, 'operation_id', (source.tx).operation_id, 'source_key', (source.tx).source_key,
          'business_date', (source.tx).business_date, 'amount', (source.tx).amount,
          'type', (source.tx).type, 'source_type', (source.tx).source_type, 'status', 'confirmed'
        )
    )
  ) then return false; end if;

  -- This receipt proves the existing cash sale covered by the transfer.
  -- It is not separate revenue evidence for the remaining Cho receipt.
  select r.id into v_receipt_id from public.pos_sales_receipts r
  where r.id = 8726 and r.business_date = p_tx.business_date and r.ref_no = '2601007389'
    and r.payment_status = 3 and r.is_canceled = false and r.final_amount = v_transfer.amount;
  if not found then return false; end if;

  return (
    select count(*) = 1 and bool_and(p.business_date = p_tx.business_date
      and p.payment_type = 1 and lower(btrim(p.payment_name)) = 'tiền mặt' and p.amount = v_transfer.amount) is true
    from public.pos_sales_receipt_payments p where p.receipt_id = v_receipt_id
  );
end $$;

revoke all on function ledger_revenue_private.verified_november_row106(public.ledger_transactions)
from public, anon, authenticated, service_role;

create or replace function ledger_revenue_private.source_blocker(
  p_tx public.ledger_transactions, p_linked boolean
) returns text language plpgsql stable set search_path = pg_catalog as $$
declare
  v_check public.ledger_transactions := p_tx;
  v_sheet_prefix text := 'sheet-recon:' || to_char(p_tx.business_date, 'YYYY-MM')
    || ':pos-' || to_char(p_tx.business_date, 'MMDD');
  v_row106 boolean := p_tx.source_key is not distinct from 'sheet:2026-11:row106:cho-net-adjustment:1917600';
  v_sheet_account text;
  v_movement jsonb;
  v_blocker text;
begin
  if p_tx.source_type = 'pos_sales_daily_payment' or p_tx.type = 'sales' then
    return 'known_pos_reference';
  end if;

  if p_tx.type = 'balance_adjustment'
    and p_tx.recognition_month is null and p_tx.category_id is null
    and p_tx.source_snapshot = '{}'::jsonb and p_tx.display_snapshot = '{}'::jsonb then
    v_sheet_account := case p_tx.source_key
      when v_sheet_prefix || '-cash:v1' then 'store_cash'
      when v_sheet_prefix || '-cho:v1' then 'cho_personal_custody'
    end;
  end if;

  -- A verified settlement can name the already-accounted POS receipt in its
  -- memo. The apply RPC checks the separate sale evidence independently.
  if not v_row106 and v_sheet_account is null and (
    ledger_revenue_private.known_pos_reference(p_tx.business_date, p_tx.source_key)
    or ledger_revenue_private.known_pos_reference(p_tx.business_date, p_tx.memo)
    or ledger_revenue_private.known_pos_reference(p_tx.business_date, p_tx.display_snapshot->>'titleOverride')
  ) then return 'known_pos_reference'; end if;

  if p_tx.status <> 'confirmed' or p_tx.source_type <> 'manual'
    or p_tx.economic_effect_sign <> 1
    or (not v_row106 and v_sheet_account is null and p_tx.source_key is not null
      and p_tx.source_key !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
    or (p_linked and p_tx.type <> 'balance_adjustment')
    or (not p_linked and p_tx.type not in ('balance_adjustment', 'income'))
    or (p_tx.type = 'income' and not exists (
      select 1 from public.ledger_categories c where c.id = p_tx.category_id
      and c.kind = 'income' and c.name = '기타 수입'
    ))
    or (p_tx.recognition_month is not null and p_tx.recognition_month <> date_trunc('month', p_tx.business_date)::date)
  then return 'unsupported_transaction'; end if;

  v_check.type := 'income';
  v_blocker := public.ledger_manual_transaction_blocker_v1(v_check);
  if v_blocker is not null then return v_blocker; end if;

  if v_row106 then
    if p_linked or not ledger_revenue_private.verified_november_row106(p_tx) then return 'unsupported_transaction'; end if;
    return null;
  end if;

  if v_sheet_account is not null then
    v_movement := ledger_revenue_private.movement(p_tx.id, case when p_linked then -p_tx.amount else p_tx.amount end);
    if not exists (
      select 1 from public.ledger_fund_accounts a
      where a.id = (v_movement->>'accountId')::bigint and a.code = v_sheet_account
    ) then return 'invalid_movements'; end if;
    if not exists (
      select 1 from public.ledger_audit_logs a
      where a.entity_type = 'transaction' and a.entity_id = p_tx.id and a.action = 'created'
        and nullif(btrim(a.reason), '') is not null
        and a.after_snapshot @> jsonb_build_object(
          'source_key', p_tx.source_key, 'business_date', p_tx.business_date, 'amount', p_tx.amount,
          'type', p_tx.type, 'source_type', p_tx.source_type
        )
    ) then return 'unsupported_transaction'; end if;
  end if;
  return null;
end $$;

create or replace function ledger_revenue_private.valid_evidence(p_evidence text)
returns boolean language sql immutable set search_path = pg_catalog as $$
  select coalesce(length(ledger_revenue_private.normalized_evidence(p_evidence)) > 0
    and length(p_evidence) <= 1000
    and ledger_revenue_private.normalized_evidence(p_evidence) !~ '^sheet-recon:[^[:space:]]+$'
    and ledger_revenue_private.normalized_evidence(p_evidence) not in (
      'sheet:2026-11:row106:cho-net-adjustment:1917600',
      'sheet:2026-11:row106:cash-to-cho:1382400'
    ), false);
$$;

commit;
