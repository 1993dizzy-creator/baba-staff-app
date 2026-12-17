-- Register eligibility separately from the original income voucher. Installation makes no ledger entries.
begin;

create schema ledger_card_private;
revoke all on schema ledger_card_private from public, anon, authenticated, service_role;

create table ledger_card_private.manual_sales (
  transaction_id bigint primary key references public.ledger_transactions(id),
  evidence text not null unique,
  verified_by bigint not null references public.users(id),
  verified_at timestamptz not null default now()
);
revoke all on ledger_card_private.manual_sales from public, anon, authenticated, service_role;

create function ledger_card_private.is_manual_sale(p_id bigint) returns boolean
language sql stable security definer set search_path = pg_catalog, public as $$
  select exists (select 1 from ledger_card_private.manual_sales where transaction_id = p_id);
$$;

create function ledger_card_private.lock_months(p_months date[]) returns void
language plpgsql set search_path = pg_catalog, public as $$
declare v_month date;
begin
  perform pg_advisory_xact_lock(hashtext('ledger_month_close_serial'));
  for v_month in select distinct m from unnest(p_months) m where m is not null order by m loop
    perform pg_advisory_xact_lock(hashtext('ledger_month_close'), hashtext(v_month::text));
    perform pg_advisory_xact_lock(hashtext('ledger_month_close:' || to_char(v_month, 'YYYY-MM')));
  end loop;
  perform pg_advisory_xact_lock(hashtext('ledger_card_clearing_balance'));
end $$;

-- Interpret the sheet delta as typed fields. Every other memo segment remains
-- subject to the shared POS-reference check, and the numeric operand must resolve
-- to a canonical same-day card ledger posting.
create function ledger_card_private.sheet_card_delta(p_tx public.ledger_transactions, p_evidence text) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  v_sheet_month text := to_char(p_tx.business_date, 'YYYY-MM');
  v_source text[] := regexp_match(p_tx.source_key, '^baba-sheet-([0-9]{6})-([A-Z]{1,3}[1-9][0-9]{0,6})-card-delta$');
  v_segment text;
  v_formula text[];
  v_citation text[];
  v_match text[];
  v_pos_id bigint;
begin
  if v_source is null or v_source[1] <> replace(v_sheet_month, '-', '')
     or p_evidence is distinct from ('baba-sheet:' || v_sheet_month || '!' || lower(v_source[2])) then
    return null;
  end if;

  foreach v_segment in array string_to_array(coalesce(p_tx.memo, ''), '·') loop
    v_segment := btrim(v_segment);
    v_match := regexp_match(v_segment, '^시트 ([1-9][0-9]{0,14}) - POS #([1-9][0-9]{0,17}) ([1-9][0-9]{0,14}) = ([1-9][0-9]{0,14}) VND$');
    if v_match is not null then
      if v_formula is not null then return null; end if;
      v_formula := v_match;
    else
      if ledger_revenue_private.known_pos_reference(p_tx.business_date, v_segment) then return null; end if;
      v_match := regexp_match(v_segment, '^GPT (1[0-2]|[1-9])월!([A-Z]{1,3}[1-9][0-9]{0,6})([[:space:]]|$)');
      if v_match is not null then
        if v_citation is not null or (select count(*) from regexp_matches(v_segment, '[0-9]월![A-Za-z]+[0-9]', 'g')) <> 1 then
          return null;
        end if;
        v_citation := v_match;
      elsif v_segment ~ '[0-9]월![A-Za-z]+[0-9]' then
        return null;
      end if;
    end if;
  end loop;

  if v_citation is null or v_formula is null or v_citation[2] <> v_source[2]
     or v_citation[1]::int <> extract(month from p_tx.business_date)
     or v_formula[4]::numeric <> p_tx.amount
     or v_formula[1]::numeric - v_formula[3]::numeric <> p_tx.amount then
    return null;
  end if;
  v_pos_id := v_formula[2]::bigint;
  if not exists (
    select 1 from public.ledger_transactions pos
    where pos.id = v_pos_id and pos.status = 'confirmed' and pos.type = 'sales'
      and pos.source_type = 'pos_sales_daily_payment' and pos.business_date = p_tx.business_date
      and pos.source_key = 'pos:' || to_char(p_tx.business_date, 'YYYY-MM-DD') || ':card'
      and pos.amount = v_formula[3]::numeric and pos.economic_effect_sign = 1 and pos.correction_of_id is null
  ) or exists (
    select 1 from public.pos_sales_receipts r
    where r.business_date = p_tx.business_date and (r.id = v_pos_id
      or v_formula[2] in (ledger_revenue_private.normalized_evidence(r.ref_id), ledger_revenue_private.normalized_evidence(r.ref_no)))
  ) then return null; end if;

  return jsonb_build_object('sheetCell', v_source[2], 'sheetMonth', v_sheet_month,
    'sheetGross', v_formula[1]::numeric, 'posLedgerTransactionId', v_pos_id,
    'posLedgerGross', v_formula[3]::numeric, 'cardDelta', p_tx.amount);
end $$;

create function public.ledger_verify_manual_card_sale_v1(
  p_transaction_id bigint, p_evidence text, p_verified boolean, p_reason text, p_actor_user_id bigint
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_tx public.ledger_transactions%rowtype;
  v_registration ledger_card_private.manual_sales%rowtype;
  v_motion jsonb;
  v_sheet_delta jsonb;
  v_month date;
  v_evidence text := ledger_revenue_private.normalized_evidence(p_evidence);
  v_reason text := nullif(btrim(p_reason), '');
begin
  if not exists (select 1 from public.users
     where id = p_actor_user_id and is_active and app_login_enabled and lower(role::text) = 'owner') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_verified is null or v_reason is null or length(v_reason) > 500
     or (p_verified and coalesce(length(v_evidence), 0) not between 3 and 200) then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  select date_trunc('month', business_date)::date into v_month
  from public.ledger_transactions where id = p_transaction_id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  perform ledger_card_private.lock_months(array[v_month]);
  select * into strict v_tx from public.ledger_transactions where id = p_transaction_id for update;
  if date_trunc('month', v_tx.business_date)::date <> v_month then
    return jsonb_build_object('status', 'stale');
  end if;
  select * into v_registration from ledger_card_private.manual_sales where transaction_id = v_tx.id;
  if p_verified and v_registration.evidence = v_evidence then
    return jsonb_build_object('status', 'already_verified', 'transactionId', v_tx.id);
  elsif not p_verified and v_registration.transaction_id is null then
    return jsonb_build_object('status', 'already_withdrawn', 'transactionId', v_tx.id);
  end if;

  if public.ledger_month_is_closed_v1(v_month)
     or exists (select 1 from public.ledger_card_fee_closures where fee_month = v_month and status = 'confirmed')
     or ledger_card_fee_private.provisional_fee(v_month) is distinct from 0 then
    return jsonb_build_object('status', 'protected_card_month');
  end if;
  if not p_verified then
    if public.ledger_card_sale_consumed_v1(v_tx.id) > 0 then
      return jsonb_build_object('status', 'card_sale_allocated');
    end if;
    delete from ledger_card_private.manual_sales where transaction_id = v_tx.id;
    insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, before_snapshot, reason)
    values (p_actor_user_id, 'manual_card_sale_withdrawn', 'transaction', v_tx.id, to_jsonb(v_registration), v_reason);
    return jsonb_build_object('status', 'withdrawn', 'transactionId', v_tx.id);
  end if;

  if v_registration.transaction_id is not null
     or exists (select 1 from ledger_card_private.manual_sales where evidence = v_evidence) then
    return jsonb_build_object('status', 'duplicate_card_evidence');
  end if;
  if v_tx.status <> 'confirmed' or v_tx.type <> 'income' or v_tx.source_type <> 'manual'
     or v_tx.amount <= 0 or v_tx.economic_effect_sign <> 1 or v_tx.category_id is distinct from 20
     or not exists (select 1 from public.ledger_categories where id = v_tx.category_id and kind = 'income' and name = '영업수입')
     or v_tx.recognition_month is distinct from v_month
     or v_tx.business_date > ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date
     or public.ledger_manual_transaction_blocker_v1(v_tx) is not null
     or public.ledger_card_sale_consumed_v1(v_tx.id) <> 0 then
    return jsonb_build_object('status', 'ineligible_manual_card_sale');
  end if;
  v_motion := public.ledger_manual_transaction_accounts_v1(v_tx);
  if v_motion is null or not exists (
    select 1 from public.ledger_fund_accounts
    where id = (v_motion->>'to')::bigint and is_active and code = 'card_clearing' and type = 'card_clearing'
  ) then return jsonb_build_object('status', 'invalid_card_movement'); end if;
  if v_tx.source_key ~* '^baba-sheet-.*-card-delta$' or v_evidence like 'baba-sheet:%' then
    v_sheet_delta := ledger_card_private.sheet_card_delta(v_tx, v_evidence);
    if v_sheet_delta is null then return jsonb_build_object('status', 'possible_pos_duplicate'); end if;
  end if;
  if ledger_revenue_private.known_pos_reference(v_tx.business_date, v_evidence)
     or ledger_revenue_private.known_pos_reference(v_tx.business_date, v_tx.source_key)
     or (v_sheet_delta is null and ledger_revenue_private.known_pos_reference(v_tx.business_date, v_tx.memo))
     or ledger_revenue_private.known_pos_reference(v_tx.business_date, to_jsonb(v_tx)->'display_snapshot'->>'titleOverride')
     or ledger_revenue_private.pos_matches(v_tx.business_date, v_tx.amount) <> '[]'::jsonb
     or exists (
       select 1 from public.ledger_transactions pos
       where pos.status = 'confirmed' and pos.source_type = 'pos_sales_daily_payment'
         and pos.source_key like 'pos:%:card' and pos.business_date = v_tx.business_date
         and (pos.amount = v_tx.amount or exists (
           select 1 from jsonb_array_elements(
             case when jsonb_typeof(pos.source_snapshot->'payments') = 'array'
               then pos.source_snapshot->'payments' else '[]'::jsonb end
           ) payment where payment->'paymentAmount' = to_jsonb(v_tx.amount)
         ))
     ) then
    return jsonb_build_object('status', 'possible_pos_duplicate');
  end if;

  insert into ledger_card_private.manual_sales(transaction_id, evidence, verified_by)
  values (v_tx.id, v_evidence, p_actor_user_id) returning * into v_registration;
  insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, after_snapshot, reason)
  values (p_actor_user_id, 'manual_card_sale_verified', 'transaction', v_tx.id,
    to_jsonb(v_registration) || jsonb_build_object('businessDate', v_tx.business_date, 'amount', v_tx.amount,
      'fundAccountId', v_motion->'to', 'sourceType', 'manual', 'distinctFromPos', true)
      || case when v_sheet_delta is null then '{}'::jsonb else jsonb_build_object('sheetDelta', v_sheet_delta) end, v_reason);
  return jsonb_build_object('status', 'verified', 'transactionId', v_tx.id);
end $$;

-- The FK makes the existing manual edit/cancel and reclassification blockers see the voucher
-- as linked. These guards also cover alternate source correction and direct write paths.
create function ledger_card_private.protect_manual_sale() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if tg_table_name = 'ledger_transactions' then
    if tg_op <> 'INSERT' and ledger_card_private.is_manual_sale(old.id) then
      raise exception 'MANUAL_CARD_SALE_VERIFIED' using errcode = '55000';
    end if;
    if tg_op <> 'DELETE' and new.correction_of_id is not null then
      perform 1 from public.ledger_transactions where id = new.correction_of_id for update;
      if ledger_card_private.is_manual_sale(new.correction_of_id) then
        raise exception 'MANUAL_CARD_SALE_VERIFIED' using errcode = '55000';
      end if;
    end if;
  else
    perform 1 from public.ledger_transactions
    where id in (case when tg_op <> 'INSERT' then old.transaction_id end,
                 case when tg_op <> 'DELETE' then new.transaction_id end)
    order by id for update;
    if (tg_op <> 'INSERT' and ledger_card_private.is_manual_sale(old.transaction_id))
       or (tg_op <> 'DELETE' and ledger_card_private.is_manual_sale(new.transaction_id)) then
      raise exception 'MANUAL_CARD_SALE_VERIFIED' using errcode = '55000';
    end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger ledger_verified_manual_card_transaction
before update or delete or insert on public.ledger_transactions
for each row execute function ledger_card_private.protect_manual_sale();
create trigger ledger_verified_manual_card_movement
before update or delete or insert on public.ledger_movements
for each row execute function ledger_card_private.protect_manual_sale();

-- Keep the existing public POS read contract. The combined card view adds an explicit source.
create view public.ledger_card_sales_v1 as
select t.id, t.business_date, t.amount, t.source_key, t.memo, t.source_type
from public.ledger_transactions t
where t.status = 'confirmed'
  and t.source_type = 'pos_sales_daily_payment' and t.source_key like 'pos:%:card'
union all
select t.id, t.business_date, t.amount, t.source_key, t.memo, t.source_type
from ledger_card_private.manual_sales s
join public.ledger_transactions t on t.id = s.transaction_id
where t.status = 'confirmed';
revoke all on public.ledger_card_sales_v1 from public, anon, authenticated, service_role;
grant select on public.ledger_card_sales_v1 to service_role;

-- Reuse the installed policy bodies, including the preflight/payroll fixes. A changed
-- function shape aborts the migration instead of silently dropping an existing safeguard.
do $card_sale_scope$
declare
  v_proc record;
  v_def text;
  v_patched text;
  v_qualified text := $pattern$(([a-z_][a-z_0-9]*\.)source_type\s*=\s*'pos_sales_daily_payment'\s*and\s*\2source_key\s+like\s*'pos:%:card')$pattern$;
  v_unqualified text := $pattern$(source_type\s*=\s*'pos_sales_daily_payment'\s*and\s*source_key\s+like\s*'pos:%:card')$pattern$;
begin
  for v_proc in select * from (values
    ('public.ledger_create_card_deposit_auto_allocate_v1(timestamptz,numeric,bigint,text,bigint)', 6),
    ('public.ledger_match_card_reconciliation_v1(bigint,jsonb,boolean,bigint)', 1),
    ('public.ledger_confirm_card_fee_month_v1(date,text,bigint)', 4),
    ('public.ledger_complete_card_month_v1(date,boolean,numeric,text,bigint)', 4),
    ('ledger_card_fee_private.finalize_month(date,bigint,bigint)', 2),
    ('public.ledger_card_fee_line_month_guard_v1()', 1),
    ('public.ledger_close_preflight_v1(date,bigint)', 1)
  ) targets(signature, occurrences) loop
    v_def := pg_get_functiondef(v_proc.signature::regprocedure);
    v_patched := regexp_replace(v_def, v_qualified, '(\1 or ledger_card_private.is_manual_sale(\2id))', 'gi');
    v_patched := regexp_replace(v_patched, '(?<![a-z_.])' || v_unqualified, '(\1 or ledger_card_private.is_manual_sale(id))', 'gi');
    if (select count(*) from regexp_matches(v_patched, 'ledger_card_private\.is_manual_sale\(', 'g')) <> v_proc.occurrences then
      raise exception 'CARD_SALE_SCOPE_MISMATCH %', v_proc.signature;
    end if;
    if v_proc.signature like 'public.ledger_create_card_deposit_auto_allocate_v1(%)' and
       (strpos(v_def, 'v_provisional:=ledger_card_fee_private.provisional_fee') = 0
        or strpos(v_def, '''autoFeeClosures'', ''[]''::jsonb') = 0) then
      raise exception 'CARD_ACTUAL_DEPOSIT_POLICY_REQUIRED';
    end if;
    execute v_patched;
  end loop;
end $card_sale_scope$;

alter function public.ledger_create_card_deposit_auto_allocate_v1(timestamptz,numeric,bigint,text,bigint)
  set schema ledger_card_private;
revoke all on function ledger_card_private.ledger_create_card_deposit_auto_allocate_v1(timestamptz,numeric,bigint,text,bigint)
  from public, anon, authenticated, service_role;

create function ledger_card_private.duplicate_deposit(p_at timestamptz, p_amount numeric, p_bank bigint) returns bigint
language sql stable set search_path = pg_catalog, public as $$
  select r.id from public.ledger_card_reconciliations r
  join public.ledger_transactions t on t.id = r.deposit_transaction_id
  where r.status <> 'cancelled' and t.occurred_at = p_at
    and r.deposit_amount = p_amount and r.destination_fund_account_id = p_bank
  order by r.id limit 1;
$$;

create function public.ledger_create_card_deposit_auto_allocate_v1(
  p_deposit_at timestamptz, p_amount numeric, p_destination_account_id bigint, p_memo text, p_actor_user_id bigint
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_date date := ((p_deposit_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date;
  v_duplicate bigint;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id and is_active and app_login_enabled
    and lower(role::text) in ('owner', 'master')) then return jsonb_build_object('status', 'forbidden'); end if;
  if not isfinite(p_deposit_at) or p_amount::text in ('NaN', 'Infinity', '-Infinity') then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  -- Serialize ordinary registrations with the preview/apply path. The existing writer
  -- takes the month and clearing locks before writing. A later registration can only
  -- disappear (cancel) while this check runs; it cannot be inserted concurrently.
  perform pg_advisory_xact_lock(hashtext('ledger_month_close_serial'));
  v_duplicate := ledger_card_private.duplicate_deposit(p_deposit_at, p_amount, p_destination_account_id);
  if v_duplicate is not null then
    return jsonb_build_object('status', 'duplicate_card_deposit', 'reconciliationId', v_duplicate);
  end if;
  if exists (select 1 from public.ledger_card_reconciliations where status <> 'cancelled' and deposit_date > v_date) then
    return jsonb_build_object('status', 'card_fifo_preview_required');
  end if;
  return ledger_card_private.ledger_create_card_deposit_auto_allocate_v1(
    p_deposit_at, p_amount, p_destination_account_id, p_memo, p_actor_user_id);
end $$;

-- Resettlement is bounded by the active suffix. Legacy/manual matches and protected
-- sales are held for review because their allocations can carry booked fees.
create function public.ledger_replay_card_deposit_fifo_v1(
  p_deposit_at timestamptz, p_amount numeric, p_memo text, p_reason text,
  p_preview_token text, p_actor_user_id bigint
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_date date := ((p_deposit_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date;
  v_today date := ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date;
  v_reason text := nullif(btrim(p_reason), '');
  v_bank bigint;
  v_clearing bigint;
  v_balance numeric;
  v_historical_floor numeric;
  v_ids bigint[];
  v_duplicate bigint;
  v_last date;
  v_months date[];
  v_deposit record;
  v_sale record;
  v_remaining numeric;
  v_amount numeric;
  v_spent jsonb := '{}';
  v_before jsonb;
  v_allocations jsonb;
  v_plan jsonb := '[]';
  v_change jsonb;
  v_token text;
  v_result jsonb;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id and is_active and app_login_enabled
      and lower(role::text) = 'owner') then return jsonb_build_object('status', 'forbidden'); end if;
  if p_deposit_at is null or not isfinite(p_deposit_at) or v_date > v_today
     or p_amount is null or p_amount::text in ('NaN', 'Infinity', '-Infinity') or p_amount <= 0 or scale(p_amount) > 3
     or v_reason is null or length(v_reason) > 500 then return jsonb_build_object('status', 'invalid_input'); end if;

  perform pg_advisory_xact_lock(hashtext('ledger_month_close_serial'));
  select greatest(v_date, max(deposit_date)) into v_last
  from public.ledger_card_reconciliations where status <> 'cancelled';
  select array_agg(distinct m) into v_months from (
    select date_trunc('month', business_date)::date m from public.ledger_card_sales_v1 where business_date <= v_last
    union all select date_trunc('month', deposit_date)::date from public.ledger_card_reconciliations
      where status <> 'cancelled' and deposit_date > v_date
    union all select date_trunc('month', v_date)::date
    union all select date_trunc('month', v_today)::date
  ) months;
  perform ledger_card_private.lock_months(v_months);

  select id into v_bank from public.ledger_fund_accounts
  where code = 'baba_corporate_bank' and is_active and type <> 'card_clearing';
  select id into v_clearing from public.ledger_fund_accounts
  where code = 'card_clearing' and is_active and type = 'card_clearing';
  if v_bank is null or v_clearing is null then return jsonb_build_object('status', 'card_account_missing'); end if;
  if p_preview_token is not null then
    select r.id into v_duplicate from public.ledger_audit_logs a
    join public.ledger_card_reconciliations r on r.id = a.entity_id
    join public.ledger_transactions t on t.id = r.deposit_transaction_id
    where a.action = 'card_fifo_replay_applied' and a.actor_user_id = p_actor_user_id
      and a.after_snapshot->>'previewToken' = p_preview_token
      and t.occurred_at = p_deposit_at and r.deposit_amount = p_amount
      and r.destination_fund_account_id = v_bank and r.memo is not distinct from nullif(btrim(p_memo), '')
      and a.reason = v_reason;
    if found then return jsonb_build_object('status', 'already_applied', 'reconciliationId', v_duplicate); end if;
  end if;
  v_duplicate := ledger_card_private.duplicate_deposit(p_deposit_at, p_amount, v_bank);
  if v_duplicate is not null then
    return jsonb_build_object('status', 'duplicate_card_deposit', 'reconciliationId', v_duplicate);
  end if;

  if public.ledger_month_is_closed_v1(date_trunc('month', v_date)::date) then
    return jsonb_build_object('status', 'month_closed');
  end if;
  select coalesce(sum(m.amount), 0) into v_balance
  from public.ledger_movements m join public.ledger_transactions t on t.id = m.transaction_id
  where m.fund_account_id = v_clearing and t.status = 'confirmed';
  if v_balance < p_amount then
    return jsonb_build_object('status', 'insufficient_card_pending', 'pendingBalance', v_balance);
  end if;
  -- Replaying allocations alone cannot fix a historical cash shortfall. Check the
  -- physical clearing balance at each affected business-day close before writing.
  with day_moves as (
    select greatest(t.business_date, v_date) balance_date, sum(m.amount) amount
    from public.ledger_movements m join public.ledger_transactions t on t.id = m.transaction_id
    where m.fund_account_id = v_clearing and t.status = 'confirmed'
    group by 1
  ), day_balances as (
    select balance_date, sum(amount) over (order by balance_date) balance from day_moves
  )
  select least(coalesce(min(balance), 0), coalesce(max(balance) filter (where balance_date = v_date), 0))
  into v_historical_floor from day_balances;
  if v_historical_floor < p_amount then
    return jsonb_build_object('status', 'insufficient_historical_card_pending', 'minimumBalance', v_historical_floor);
  end if;

  select array_agg(r.id order by r.deposit_date, r.id) into v_ids
  from public.ledger_card_reconciliations r where r.status <> 'cancelled' and r.deposit_date > v_date;
  if v_ids is null then return jsonb_build_object('status', 'card_fifo_replay_not_required'); end if;
  if exists (select 1 from public.ledger_card_reconciliations
      where status in ('unmatched', 'partial')) then
    return jsonb_build_object('status', 'legacy_unallocated_deposits');
  end if;

  -- Lock the source rows in the same order as ordinary settlement. The existing sale
  -- consumption function counts both reservations and active fee lines.
  perform 1 from public.ledger_transactions t
  where t.id in (select id from public.ledger_card_sales_v1 where business_date <= v_last)
     or t.id in (select deposit_transaction_id from public.ledger_card_reconciliations where id = any(v_ids))
  order by t.id for update;
  if exists (select 1 from public.ledger_card_sales_v1 s
        where public.ledger_card_sale_consumed_v1(s.id) > s.amount)
     or exists (select 1 from public.ledger_card_reconciliation_lines l
        join public.ledger_card_reconciliations r on r.id = l.reconciliation_id
        left join public.ledger_card_sales_v1 s on s.id = l.pos_card_transaction_id
        where r.status <> 'cancelled' and (s.id is null or s.business_date > r.deposit_date)) then
    return jsonb_build_object('status', 'card_data_invalid');
  end if;
  if exists (
    select 1 from public.ledger_card_reconciliations r
    join public.ledger_transactions t on t.id = r.deposit_transaction_id
    where r.id = any(v_ids) and (
      r.status <> 'auto_allocated' or t.status <> 'confirmed' or t.type <> 'card_settlement_deposit'
      or t.source_type <> 'card_settlement_deposit' or t.amount <> r.deposit_amount
      or t.business_date <> r.deposit_date or r.destination_fund_account_id <> v_bank
      or exists (select 1 from public.ledger_transactions x where x.correction_of_id = t.id and x.status = 'confirmed')
      or r.deposit_amount <> (select coalesce(sum(l.allocated_gross_amount), 0)
        from public.ledger_card_reconciliation_lines l where l.reconciliation_id = r.id)
      or (select count(*) from public.ledger_movements m where m.transaction_id = t.id) <> 2
      or not exists (select 1 from public.ledger_movements m where m.transaction_id = t.id
        and m.fund_account_id = v_clearing and m.amount = -r.deposit_amount)
      or not exists (select 1 from public.ledger_movements m where m.transaction_id = t.id
        and m.fund_account_id = v_bank and m.amount = r.deposit_amount)
    )
  ) then return jsonb_build_object('status', 'unsupported_card_reconciliation'); end if;

  for v_deposit in
    select 0::bigint id, v_date deposit_date, p_amount deposit_amount
    union all
    select r.id, r.deposit_date, r.deposit_amount from public.ledger_card_reconciliations r where r.id = any(v_ids)
    order by deposit_date, id
  loop
    v_remaining := v_deposit.deposit_amount;
    v_allocations := '[]';
    for v_sale in
      with sale_balances as (
        select s.id, s.business_date, s.source_type, date_trunc('month', s.business_date)::date sale_month,
          s.amount - public.ledger_card_sale_consumed_v1(s.id)
            + coalesce((select sum(l.allocated_gross_amount) from public.ledger_card_reconciliation_lines l
                where l.pos_card_transaction_id = s.id and l.reconciliation_id = any(v_ids)), 0)
            - coalesce((v_spent->>s.id::text)::numeric, 0) outstanding
        from public.ledger_card_sales_v1 s where s.business_date <= v_deposit.deposit_date
      ), month_balances as (
        select *, sum(outstanding) over (partition by sale_month) month_outstanding
        from sale_balances where outstanding > 0
      )
      select b.*, ledger_card_fee_private.provisional_fee(b.sale_month) provisional
      from month_balances b order by business_date, id
    loop
      exit when v_remaining = 0;
      -- A prior closed month's fully reserved remainder (e.g. #4119) has no principal.
      if v_sale.provisional > 0 and v_sale.provisional = v_sale.month_outstanding
         and v_sale.sale_month < date_trunc('month', v_deposit.deposit_date)::date
         and public.ledger_month_is_closed_v1(v_sale.sale_month) then continue; end if;
      if v_sale.provisional is distinct from 0 then
        return jsonb_build_object('status', 'protected_card_month', 'month', v_sale.sale_month);
      end if;
      v_amount := least(v_remaining, v_sale.outstanding);
      v_spent := jsonb_set(v_spent, array[v_sale.id::text],
        to_jsonb(coalesce((v_spent->>v_sale.id::text)::numeric, 0) + v_amount));
      v_allocations := v_allocations || jsonb_build_array(jsonb_build_object(
        'transactionId', v_sale.id, 'businessDate', v_sale.business_date,
        'sourceType', v_sale.source_type, 'allocatedAmount', v_amount));
      v_remaining := v_remaining - v_amount;
    end loop;
    if v_remaining <> 0 then
      return jsonb_build_object('status', 'insufficient_unsettled_card_sales',
        'reconciliationId', nullif(v_deposit.id, 0), 'unallocatedAmount', v_remaining);
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
      'transactionId', s.id, 'businessDate', s.business_date, 'sourceType', s.source_type,
      'allocatedAmount', l.allocated_gross_amount) order by s.business_date, s.id), '[]')
    into v_before
    from public.ledger_card_reconciliation_lines l join public.ledger_card_sales_v1 s on s.id = l.pos_card_transaction_id
    where l.reconciliation_id = v_deposit.id;

    if v_before is distinct from v_allocations then
      if public.ledger_month_is_closed_v1(date_trunc('month', v_deposit.deposit_date)::date)
         or exists (
           select 1 from jsonb_array_elements(v_before || v_allocations) a
           cross join lateral (select date_trunc('month', (a->>'businessDate')::date)::date m) sm
           where public.ledger_month_is_closed_v1(sm.m)
             or ledger_card_fee_private.provisional_fee(sm.m) is distinct from 0
             or exists (select 1 from public.ledger_card_fee_closures c where c.status = 'confirmed' and c.fee_month = sm.m)
         ) then return jsonb_build_object('status', 'protected_card_month', 'reconciliationId', nullif(v_deposit.id, 0)); end if;
      v_plan := v_plan || jsonb_build_array(jsonb_build_object('reconciliationId', nullif(v_deposit.id, 0),
        'depositDate', v_deposit.deposit_date, 'depositAmount', v_deposit.deposit_amount,
        'before', v_before, 'after', v_allocations));
    end if;
  end loop;

  v_token := encode(sha256(convert_to(jsonb_build_array(p_actor_user_id, extract(epoch from p_deposit_at),
    p_amount, v_bank, nullif(btrim(p_memo), ''), v_reason, v_plan)::text, 'UTF8')), 'hex');
  if p_preview_token is null then
    return jsonb_build_object('status', 'preview', 'previewToken', v_token, 'changes', v_plan);
  end if;
  if p_preview_token <> v_token then return jsonb_build_object('status', 'stale_card_fifo_preview'); end if;

  -- Archive complete original line records before replacing the affected lines.
  for v_change in select value from jsonb_array_elements(v_plan) where value->>'reconciliationId' is not null loop
    insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, before_snapshot, after_snapshot, reason)
    select p_actor_user_id, 'card_fifo_reallocated', 'card_reconciliation', (v_change->>'reconciliationId')::bigint,
      jsonb_build_object('allocations', v_change->'before', 'lines', jsonb_agg(to_jsonb(l) order by l.id)),
      jsonb_build_object('allocations', v_change->'after', 'previewToken', v_token), v_reason
    from public.ledger_card_reconciliation_lines l where l.reconciliation_id = (v_change->>'reconciliationId')::bigint;
  end loop;

  delete from public.ledger_card_reconciliation_lines l using jsonb_array_elements(v_plan) c
  where l.reconciliation_id = (c->>'reconciliationId')::bigint;
  insert into public.ledger_card_reconciliation_lines(reconciliation_id, pos_card_transaction_id, allocated_gross_amount)
  select (c->>'reconciliationId')::bigint, (a->>'transactionId')::bigint, (a->>'allocatedAmount')::numeric
  from jsonb_array_elements(v_plan) c cross join lateral jsonb_array_elements(c->'after') a
  where c->>'reconciliationId' is not null;

  -- Retain the ordinary writer's bank/voucher/audit contract. After allocating the
  -- suffix, the new deposit's own FIFO must still match the reviewed plan exactly.
  v_result := ledger_card_private.ledger_create_card_deposit_auto_allocate_v1(
    p_deposit_at, p_amount, v_bank, p_memo, p_actor_user_id);
  if v_result->>'status' is distinct from 'created' then
    raise exception using errcode = 'BC001', detail = v_result::text;
  end if;
  if (select jsonb_agg(jsonb_build_array(a->'transactionId', a->'allocatedAmount') order by n)
      from jsonb_array_elements(v_result->'allocations') with ordinality as l(a, n))
     is distinct from
     (select jsonb_agg(jsonb_build_array(a->'transactionId', a->'allocatedAmount') order by n)
      from jsonb_array_elements(v_plan->0->'after') with ordinality as l(a, n)) then
    raise exception 'CARD_FIFO_PLAN_MISMATCH';
  end if;
  insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, after_snapshot, reason)
  values (p_actor_user_id, 'card_fifo_replay_applied', 'card_reconciliation', (v_result->>'reconciliationId')::bigint,
    jsonb_build_object('previewToken', v_token, 'changes', v_plan), v_reason);
  return v_result || jsonb_build_object('previewToken', v_token, 'changes', v_plan);
exception when sqlstate 'BC001' then
  get stacked diagnostics v_reason = pg_exception_detail;
  return v_reason::jsonb;
end $$;

-- A cancellation cannot invalidate a confirmed fee or reopen a FIFO gap in an
-- explicitly replayed chain. Other cancellation paths retain their current contract.
do $cancel_guard$
declare
  v_def text := pg_get_functiondef('public.ledger_cancel_card_reconciliation_v1(bigint,text,bigint)'::regprocedure);
  v_anchor text := 'select count(*) into v_difference_count';
  v_guard text := $guard$
  if exists (
    select 1 from public.ledger_card_reconciliation_lines l
    join public.ledger_transactions t on t.id = l.pos_card_transaction_id
    where l.reconciliation_id = v_rec.id
      and (ledger_card_fee_private.provisional_fee(date_trunc('month', t.business_date)::date) is distinct from 0
        or exists (select 1 from public.ledger_card_fee_closures c
          where c.fee_month = date_trunc('month', t.business_date)::date and c.status = 'confirmed'))
  ) or exists (
    select 1 from public.ledger_card_fee_closures c
    join public.ledger_transactions t on t.id = c.expense_transaction_id
    where c.status = 'confirmed' and t.source_snapshot->>'triggerDepositReconciliationId' = v_rec.id::text
  ) then return jsonb_build_object('status', 'protected_card_month'); end if;
  if exists (select 1 from public.ledger_audit_logs where entity_type = 'card_reconciliation' and entity_id = v_rec.id
      and action in ('card_fifo_replay_applied', 'card_fifo_reallocated'))
     and exists (select 1 from public.ledger_card_reconciliations r where r.status <> 'cancelled'
       and (r.deposit_date, r.id) > (v_rec.deposit_date, v_rec.id)) then
    return jsonb_build_object('status', 'card_fifo_later_deposits');
  end if;

  $guard$;
begin
  if length(v_def) - length(replace(v_def, v_anchor, '')) <> length(v_anchor) then
    raise exception 'CARD_CANCELLATION_GUARD_SHAPE_MISMATCH';
  end if;
  execute replace(v_def, v_anchor, v_guard || v_anchor);
end $cancel_guard$;

revoke execute on all functions in schema ledger_card_private from public, anon, authenticated, service_role;
revoke all on function public.ledger_verify_manual_card_sale_v1(bigint,text,boolean,text,bigint),
  public.ledger_create_card_deposit_auto_allocate_v1(timestamptz,numeric,bigint,text,bigint),
  public.ledger_replay_card_deposit_fifo_v1(timestamptz,numeric,text,text,text,bigint)
  from public, anon, authenticated, service_role;
grant execute on function public.ledger_verify_manual_card_sale_v1(bigint,text,boolean,text,bigint),
  public.ledger_create_card_deposit_auto_allocate_v1(timestamptz,numeric,bigint,text,bigint),
  public.ledger_replay_card_deposit_fifo_v1(timestamptz,numeric,text,text,text,bigint) to service_role;

commit;
