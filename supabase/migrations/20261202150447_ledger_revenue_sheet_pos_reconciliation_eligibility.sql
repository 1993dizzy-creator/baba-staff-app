-- Recognize the versioned, date-bound POS reconciliation rows imported from the sheet.
begin;

create or replace function ledger_revenue_private.known_pos_reference(p_date date, p_evidence text)
returns boolean language sql stable set search_path = pg_catalog as $$
  select coalesce(p_evidence ~* '(^|[^[:alnum:]_])(pos|cukcuk)([[:space:]]+(receipt|ref|invoice))?[[:space:]]*[:#]', false)
     or exists (
       select 1 from public.pos_sales_receipts r
       where r.business_date = p_date and (
         -- Sheet audit notes use #<internal receipt id> as well as POS ref_no.
         r.id::text in (
           select match[1] from regexp_matches(p_evidence, '#[[:space:]]*([0-9]+)', 'g') as match
         )
         or exists (
           select 1 from unnest(array[r.ref_id, r.ref_no]) ref
           where ref is not null and btrim(ref) <> '' and (
             ledger_revenue_private.normalized_evidence(ref) = ledger_revenue_private.normalized_evidence(p_evidence)
             or (length(ref) >= 6 and lower(ref) in (
               select token from regexp_split_to_table(lower(p_evidence), '[^[:alnum:]_-]+') token
             ))
           )
         )
       )
     );
$$;

create or replace function ledger_revenue_private.source_blocker(
  p_tx public.ledger_transactions, p_linked boolean
) returns text language plpgsql stable set search_path = pg_catalog as $$
declare
  v_check public.ledger_transactions := p_tx;
  v_sheet_prefix text := 'sheet-recon:' || to_char(p_tx.business_date, 'YYYY-MM')
    || ':pos-' || to_char(p_tx.business_date, 'MMDD');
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

  -- The memo of a sheet settlement can name the POS receipt whose payment
  -- method was reconciled. The apply RPC still checks sale evidence for POS
  -- references, including the evidence for sales on a linked settlement leg.
  if v_sheet_account is null and (
    ledger_revenue_private.known_pos_reference(p_tx.business_date, p_tx.source_key)
    or ledger_revenue_private.known_pos_reference(p_tx.business_date, p_tx.memo)
    or ledger_revenue_private.known_pos_reference(p_tx.business_date, p_tx.display_snapshot->>'titleOverride')
  ) then return 'known_pos_reference'; end if;

  if p_tx.status <> 'confirmed' or p_tx.source_type <> 'manual'
    or p_tx.economic_effect_sign <> 1
    or (v_sheet_account is null and p_tx.source_key is not null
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

-- A ledger source key identifies a settlement row. On its own it does not
-- substantiate a separate sale.
create or replace function ledger_revenue_private.valid_evidence(p_evidence text)
returns boolean language sql immutable set search_path = pg_catalog as $$
  select coalesce(length(ledger_revenue_private.normalized_evidence(p_evidence)) > 0
    and length(p_evidence) <= 1000
    and ledger_revenue_private.normalized_evidence(p_evidence) !~ '^sheet-recon:[^[:space:]]+$', false);
$$;

commit;
