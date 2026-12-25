-- BABA-DOT-01E-F-9-B. An Liên (ledger party 27) fruit, paid in full at purchase: the amount in the
-- ledger sheet is what was paid, and a shortfall under 10,000 VND is settled without cash.
-- Additive only: six new functions and one insert trigger. No table, existing function or row is changed.
-- The cash part is the existing ledger_pay_payables_v1; the noncash part is the existing
-- 'payable_small_difference_writeoff' ledger_correction contract read by lib/ledger/payables.ts.
begin;

-- One canonical request body, shared by the writer and the status read.
create function public.ledger_purchase_difference_payload_v1(
  p_party_id bigint, p_business_date date, p_payable_ids bigint[], p_original_amount numeric, p_paid_amount numeric,
  p_fund_account_id bigint, p_occurred_at timestamptz, p_payment_transaction_id bigint, p_basis text, p_sheet_reference text,
  p_sheet_source_key text, p_payment_confirmed boolean
) returns jsonb language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object('kind', 'purchase_difference_settlement', 'partyId', p_party_id, 'businessDate', p_business_date,
    'payableIds', (select jsonb_agg(id order by id) from unnest(p_payable_ids) id),
    'originalAmount', p_original_amount, 'paidAmount', p_paid_amount, 'fundAccountId', p_fund_account_id,
    'occurredAt', to_char(p_occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    'paymentTransactionId', p_payment_transaction_id, 'basis', p_basis, 'sheetReference', btrim(p_sheet_reference),
    'sheetSourceKey', btrim(p_sheet_source_key), 'paymentConfirmed', p_payment_confirmed);
$$;

-- One sheet entry, whatever business date the key carries: file, tab and entry id of the existing
-- sheet-entry:<file>:<tab>:<business date>:<entry id> key. Null for every other kind of source key.
create function public.ledger_sheet_source_id_v1(p_source_key text) returns text
language sql immutable set search_path = pg_catalog as $$
  select m[1] || ':' || m[2] || ':' || lower(m[3])
  from regexp_match(btrim(p_source_key), '^sheet-entry:([^:]+):([^:]+):[^:]*:([^:]+)$') m;
$$;

-- The other direction: a manual entry cannot book a sheet entry that a settlement already used.
-- unique_violation is what ledger_create_manual_transaction_v1 already answers as duplicate_source.
create function public.ledger_sheet_source_guard_v1() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_source_id text := public.ledger_sheet_source_id_v1(new.source_key);
begin
  if v_source_id is null then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('ledger-sheet-source:' || v_source_id, 0));
  if exists (select 1 from public.ledger_transactions t where t.source_type = 'ledger_correction'
      and t.source_snapshot->>'sheetSourceId' = v_source_id) then
    raise exception using errcode = 'unique_violation', message = 'LEDGER_SHEET_SOURCE_USED';
  end if;
  return new;
end $$;

-- Named to run before the other insert guards: both paths take the source lock before any month lock.
create trigger ledger_a_sheet_source_guard before insert on public.ledger_transactions
  for each row when (new.source_type = 'manual' and new.source_key like 'sheet-entry:%')
  execute function public.ledger_sheet_source_guard_v1();

-- What one request really is, from the ledger rows and not from its recorded result:
--   not_recorded  no trace of the key: never committed (or still running behind the request lock)
--   rejected      a stored refusal that wrote nothing
--   completed     payment, cash movement, writeoffs, every allocation, every payable and both audits agree
--   held          anything else. Never paid again, never reported as done.
create function public.ledger_purchase_difference_state_v1(p_request_id uuid) returns text
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  r public.ledger_payable_payment_requests%rowtype; p jsonb; s jsonb; v_payment bigint; v_party bigint; v_date date; v_rows jsonb;
begin
  select * into r from public.ledger_payable_payment_requests where request_id = p_request_id;
  if not found then
    return case when exists (select 1 from public.ledger_transactions where operation_id = p_request_id) then 'held' else 'not_recorded' end;
  end if;
  p := r.request_payload; s := r.result;
  if r.completed_at is null or p->>'kind' is distinct from 'purchase_difference_settlement' or nullif(s->>'status', '') is null then return 'held'; end if;
  if s->>'status' <> 'settled' then
    return case when r.payment_transaction_id is null
      and not exists (select 1 from public.ledger_transactions where operation_id = p_request_id) then 'rejected' else 'held' end;
  end if;
  v_payment := (s->>'paymentTransactionId')::bigint; v_party := (p->>'partyId')::bigint; v_date := (p->>'businessDate')::date;
  v_rows := s->'payables';
  if jsonb_typeof(v_rows) is distinct from 'array' then return 'held'; end if;
  return case when coalesce(
    p->'paymentConfirmed' = 'true'::jsonb and s->'originalAmount' = p->'originalAmount' and s->'paidAmount' = p->'paidAmount'
    and case when p->>'paymentTransactionId' is null then r.payment_transaction_id = v_payment
      else r.payment_transaction_id is null and (p->>'paymentTransactionId')::bigint = v_payment end
    -- The actual payment, its one cash movement and its audit.
    and exists (select 1 from public.ledger_transactions t where t.id = v_payment and t.type = 'payable_payment' and t.status = 'confirmed'
      and t.source_type = 'manual' and t.party_id = v_party and t.business_date = v_date and t.amount = (p->>'paidAmount')::numeric
      and (p->>'occurredAt' is null or to_char(t.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') = p->>'occurredAt'))
    and (select count(*) = 1 and bool_and(m.fund_account_id = (p->>'fundAccountId')::bigint and m.amount = -(p->>'paidAmount')::numeric)
      from public.ledger_movements m where m.transaction_id = v_payment)
    and (select count(*) = 1 and bool_and(l.after_snapshot @> jsonb_build_object('paymentTransactionId', v_payment, 'partyId', v_party,
        'amount', p->'paidAmount', 'fundAccountId', p->'fundAccountId'))
      from public.ledger_audit_logs l where l.entity_type = 'transaction' and l.entity_id = v_payment and l.action = 'payable_payment_created')
    -- The recorded split adds up and names exactly the requested payables.
    and (select sum((x->>'originalAmount')::numeric) = (p->>'originalAmount')::numeric and sum((x->>'paidAmount')::numeric) = (p->>'paidAmount')::numeric
        and sum((x->>'writeoffAmount')::numeric) = (p->>'originalAmount')::numeric - (p->>'paidAmount')::numeric
        and jsonb_agg(x->'payableId' order by (x->>'payableId')::bigint)
          filter (where p->>'paymentTransactionId' is null or (x->>'writeoffAmount')::numeric > 0) = p->'payableIds'
      from jsonb_array_elements(v_rows) x)
    and (select count(*) from public.ledger_payable_allocations a where a.payment_transaction_id = v_payment) = jsonb_array_length(v_rows)
    and (select count(*) from public.ledger_transactions t where t.operation_id = p_request_id)
      = (select count(*) from jsonb_array_elements(v_rows) x where (x->>'writeoffAmount')::numeric > 0)
    -- Every payable the payment touches, not only the one with the shortfall.
    and not exists (select 1 from jsonb_array_elements(v_rows) x where not coalesce(
      exists (select 1 from public.ledger_payables y join public.ledger_transactions e on e.id = y.expense_transaction_id
        where y.id = (x->>'payableId')::bigint and y.party_id = v_party and y.status = 'paid' and y.original_amount = (x->>'originalAmount')::numeric
          and e.type = 'expense' and e.status = 'confirmed' and e.amount = y.original_amount and e.business_date = v_date)
      and (select sum(a.allocated_amount) = (x->>'originalAmount')::numeric
          and count(*) = case when (x->>'writeoffAmount')::numeric > 0 then 2 else 1 end
          and count(*) filter (where a.payment_transaction_id = v_payment and a.allocated_amount = (x->>'paidAmount')::numeric) = 1
        from public.ledger_payable_allocations a where a.payable_id = (x->>'payableId')::bigint)
      and ((x->>'writeoffAmount')::numeric = 0 or exists (
        select 1 from public.ledger_transactions w
          join public.ledger_payable_allocations a on a.payment_transaction_id = w.id and a.payable_id = (x->>'payableId')::bigint and a.allocated_amount = w.amount
        where w.id = (x->>'writeoffTransactionId')::bigint and w.operation_id = p_request_id and w.amount = (x->>'writeoffAmount')::numeric
          and w.type = 'expense' and w.status = 'confirmed' and w.source_type = 'ledger_correction' and w.economic_effect_sign = -1
          and w.party_id = v_party and w.business_date = v_date and w.recognition_month = date_trunc('month', v_date)::date
          and w.source_key = 'payable-small-diff:' || to_char(v_date, 'YYYY-MM') || ':' || (x->>'payableId')
          and w.source_snapshot @> jsonb_build_object('adjustmentType', 'payable_small_difference_writeoff', 'nonCash', true, 'cashMovementAmount', 0,
            'payableId', x->'payableId', 'originalAmount', x->'originalAmount', 'writeoffAmount', x->'writeoffAmount', 'paymentTransactionId', v_payment,
            'sheetSourceKey', p->'sheetSourceKey', 'sheetReference', p->'sheetReference', 'paymentConfirmed', true)
          and not exists (select 1 from public.ledger_movements m where m.transaction_id = w.id)
          and (select count(*) = 1 and bool_and(l.actor_user_id = r.actor_user_id and l.after_snapshot @> w.source_snapshot)
            from public.ledger_audit_logs l where l.entity_type = 'transaction' and l.entity_id = w.id and l.action = 'payable_small_difference_settled'))),
      false)), false) then 'completed' else 'held' end;
exception when data_exception then return 'held'; -- a damaged record is not proof of anything
end $$;

-- p_payment_confirmed: the actor's explicit statement that the sheet shows this purchase as fully paid.
-- p_sheet_source_key: sheet-entry:<file>:<tab>:<business date>:<entry id>, the identity already used for fixed
-- manual entries. p_sheet_reference is the cell it was read from: evidence, and a second reuse check.
-- p_payable_ids: every payable of that purchase day that still has a balance.
-- p_payment_transaction_id null: record the actual payment and settle the shortfall together.
-- p_payment_transaction_id set: that payment is already recorded; only the shortfall is settled.
create function public.ledger_settle_purchase_difference_v1(
  p_request_id uuid, p_party_id bigint, p_business_date date, p_payable_ids bigint[],
  p_original_amount numeric, p_paid_amount numeric, p_fund_account_id bigint, p_occurred_at timestamptz,
  p_payment_transaction_id bigint, p_basis text, p_sheet_reference text,
  p_sheet_source_key text, p_payment_confirmed boolean, p_actor_user_id bigint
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
  v_row record; v_snapshot jsonb; v_writeoff_id bigint;
  v_memo text; v_state text; v_source text[]; v_source_id text := public.ledger_sheet_source_id_v1(p_sheet_source_key);
  v_cell text := substring(upper(regexp_replace(p_sheet_reference, '[[:space:]$]', '', 'g')) from '^[^!]+!([A-Z]{1,3}[1-9][0-9]{0,5})$');
begin
  select lower(role::text) into v_role from public.users
    where id = p_actor_user_id and is_active = true and app_login_enabled = true;
  if coalesce(v_role, '') not in ('owner', 'master') then return jsonb_build_object('status', 'forbidden'); end if;
  if p_request_id is null then return jsonb_build_object('status', 'idempotency_key_required'); end if;
  if p_payment_confirmed is not true then return jsonb_build_object('status', 'confirmation_required'); end if;
  if p_party_id is null or p_business_date is null or not isfinite(p_business_date) or p_fund_account_id is null
    or coalesce(array_ndims(p_payable_ids), 0) <> 1 or array_position(p_payable_ids, null) is not null
    or (select count(distinct id) from unnest(p_payable_ids) id) <> cardinality(p_payable_ids)
    or p_original_amount is null or p_paid_amount is null
    or p_original_amount::text in ('NaN', 'Infinity', '-Infinity') or p_paid_amount::text in ('NaN', 'Infinity', '-Infinity')
    or p_original_amount <= 0 or p_paid_amount <= 0
    or round(p_original_amount, 3) <> p_original_amount or round(p_paid_amount, 3) <> p_paid_amount
    or (p_payment_transaction_id is null) <> (p_occurred_at is not null) or not isfinite(coalesce(p_occurred_at, now()))
    or p_basis is null or p_basis not in ('prepaid', 'same_day_final')
    or nullif(btrim(p_sheet_reference), '') is null or length(btrim(p_sheet_reference)) > 200
    or nullif(btrim(p_sheet_source_key), '') is null or length(btrim(p_sheet_source_key)) > 240 then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  v_payload := public.ledger_purchase_difference_payload_v1(p_party_id, p_business_date, p_payable_ids, p_original_amount,
    p_paid_amount, p_fund_account_id, p_occurred_at, p_payment_transaction_id, p_basis, p_sheet_reference,
    p_sheet_source_key, p_payment_confirmed);

  -- Same request table and request lock as ledger_pay_payables_v2: one key, one meaning.
  perform pg_advisory_xact_lock(hashtextextended('ledger-payable-request:' || p_request_id::text, 0));
  select * into v_existing from public.ledger_payable_payment_requests where request_id = p_request_id;
  v_state := public.ledger_purchase_difference_state_v1(p_request_id);
  if v_existing.request_id is not null then
    if v_existing.actor_user_id <> p_actor_user_id or v_existing.request_payload <> v_payload then
      return jsonb_build_object('status', 'idempotency_conflict');
    end if;
    if v_existing.completed_at is null or nullif(v_existing.result->>'status', '') is null then
      return jsonb_build_object('status', 'idempotency_state_invalid');
    end if;
    -- A recorded success is repeated only while the ledger still proves it.
    if v_state not in ('completed', 'rejected') then return jsonb_build_object('status', 'settlement_evidence_mismatch'); end if;
    return v_existing.result || case when v_state = 'completed' then '{"replayed":true}'::jsonb else '{}'::jsonb end;
  end if;
  if v_state <> 'not_recorded' then return jsonb_build_object('status', 'settlement_evidence_mismatch'); end if;

  -- The sheet source lock shared with manual entries, the month close lock of ledger_close_month_v1, then the party lock shared with ordinary payments.
  perform pg_advisory_xact_lock(hashtextextended('ledger-sheet-source:' || v_source_id, 0));
  perform pg_advisory_xact_lock(hashtext('ledger_month_close'), hashtext(v_month::text));
  perform pg_advisory_xact_lock(hashtextextended('ledger-payable-party:' || p_party_id::text, 0));
  insert into public.ledger_payable_payment_requests(request_id, actor_user_id, request_payload)
    values (p_request_id, p_actor_user_id, v_payload);

  <<checks>>
  begin
    v_status := 'party_not_eligible';
    exit checks when p_party_id <> c_party
      or not exists (select 1 from public.ledger_parties where id = p_party_id and is_active);
    -- The source must be identified by the sheet file, tab, date and a stable entry id. A row or cell
    -- position moves when the sheet is edited, so it is not an identity.
    v_status := 'sheet_source_unclear';
    v_source := regexp_match(btrim(p_sheet_source_key),
      '^sheet-entry:([A-Za-z0-9_-]{20,}):([A-Za-z0-9_-]+):([0-9]{4}-[0-9]{2}-[0-9]{2}):([a-z0-9][a-z0-9_-]{5,119})$');
    exit checks when v_source is null or v_source[4] !~ '[a-z]{3}'
      or v_source[4] ~ '(^|[-_])((row|line|cell|hang)[-_]?[0-9]+|[a-uw-z][0-9]{1,6}|[a-z]{2}[0-9]{1,6})($|[-_])'
      or v_cell is null;
    -- The tab of another month or fiscal year, or the entry of another day.
    v_status := 'sheet_source_mismatch';
    exit checks when v_source[3] <> to_char(p_business_date, 'YYYY-MM-DD')
      or (v_source[2] ~ '^20[0-9]{2}(0[1-9]|1[0-2])01$' and v_source[2] <> to_char(v_month, 'YYYYMMDD'));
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

    -- The same entry id or the same cell of that file and tab already settled something, whatever date or
    -- request id is given now; or the entry is booked as a manual entry. Read under the source and party locks.
    v_status := 'sheet_source_used';
    exit checks when exists (select 1 from public.ledger_transactions t where t.party_id = p_party_id and t.source_type = 'ledger_correction'
        and (t.source_snapshot->>'sheetSourceId' = v_source_id or (t.source_snapshot->>'sheetFileId' = v_source[1]
          and t.source_snapshot->>'sheetTabId' = v_source[2] and t.source_snapshot->>'sheetCell' = v_cell)))
      or exists (select 1 from public.ledger_transactions t where t.source_type = 'manual' and t.status <> 'cancelled'
        and t.source_key like 'sheet-entry:%' and public.ledger_sheet_source_id_v1(t.source_key) = v_source_id);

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
              where payment_transaction_id = v_payment.id) <> p_paid_amount
        or (select count(*) <> 1 or not bool_and(after_snapshot @> jsonb_build_object('paymentTransactionId', v_payment.id, 'partyId', p_party_id,
                'amount', p_paid_amount, 'fundAccountId', p_fund_account_id))
              from public.ledger_audit_logs where entity_type = 'transaction' and entity_id = v_payment.id and action = 'payable_payment_created');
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
      'sheetSourceKey', btrim(p_sheet_source_key), 'sheetSourceId', v_source_id, 'sheetFileId', v_source[1], 'sheetTabId', v_source[2], 'sheetFiscalYear', extract(year from p_business_date)::int,
      'sheetEntryId', v_source[4], 'sheetCell', v_cell, 'paymentConfirmed', true, 'paymentConfirmedBy', p_actor_user_id,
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
  end loop;

  v_result := jsonb_build_object('status', 'settled', 'paymentTransactionId', v_payment_id, 'paymentCreated', p_payment_transaction_id is null,
    'originalAmount', p_original_amount, 'paidAmount', p_paid_amount, 'differenceAmount', v_difference, 'remainingAmount', 0,
    'payables', (select jsonb_agg(jsonb_build_object('payableId', p.id, 'originalAmount', p.original_amount, 'paidAmount', a.allocated_amount,
        'writeoffAmount', coalesce(w.amount, 0), 'writeoffTransactionId', w.id) order by p.id)
      from public.ledger_payables p join public.ledger_payable_allocations a on a.payable_id = p.id and a.payment_transaction_id = v_payment_id
        left join public.ledger_transactions w on w.operation_id = p_request_id and w.source_snapshot->'payableId' = to_jsonb(p.id)
      where p.id = any(v_covered)));
  -- payment_transaction_id is unique: an existing payment stays with the request that recorded it.
  update public.ledger_payable_payment_requests set result = v_result, completed_at = now(),
    payment_transaction_id = case when p_payment_transaction_id is null then v_payment_id end where request_id = p_request_id;
  -- Payment, writeoff, status, audit and request commit together and prove each other, or not at all.
  if public.ledger_purchase_difference_state_v1(p_request_id) <> 'completed' then
    raise exception using errcode = 'P0001', message = 'PURCHASE_DIFFERENCE_NOT_BALANCED';
  end if;
  return v_result;
end $$;

-- Read back one settlement after an unknown outcome; writes nothing. "unconfirmed" never means "not
-- recorded". resendable: the key left no trace, so the same key and body may be sent again.
create function public.ledger_purchase_difference_settlement_status_v1(
  p_request_id uuid, p_party_id bigint, p_business_date date, p_payable_ids bigint[],
  p_original_amount numeric, p_paid_amount numeric, p_fund_account_id bigint, p_occurred_at timestamptz,
  p_payment_transaction_id bigint, p_basis text, p_sheet_reference text,
  p_sheet_source_key text, p_payment_confirmed boolean, p_actor_user_id bigint
) returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  v_request public.ledger_payable_payment_requests%rowtype; v_state text;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id and is_active and app_login_enabled
    and lower(role::text) in ('owner', 'master')) then return '{"status":"forbidden"}'; end if;
  v_state := public.ledger_purchase_difference_state_v1(p_request_id);
  if v_state = 'not_recorded' then return '{"status":"unconfirmed","resendable":true}'; end if;
  select * into v_request from public.ledger_payable_payment_requests where request_id = p_request_id;
  if v_state not in ('completed', 'rejected') or v_request.actor_user_id is distinct from p_actor_user_id
    or v_request.request_payload is distinct from public.ledger_purchase_difference_payload_v1(p_party_id, p_business_date, p_payable_ids,
      p_original_amount, p_paid_amount, p_fund_account_id, p_occurred_at, p_payment_transaction_id, p_basis, p_sheet_reference,
      p_sheet_source_key, p_payment_confirmed) then
    return '{"status":"unconfirmed","resendable":false}';
  end if;
  if v_state = 'rejected' then return jsonb_build_object('status', 'rejected', 'reason', v_request.result->>'status'); end if;
  return jsonb_build_object('status', 'completed', 'result', v_request.result);
end $$;

revoke all on function public.ledger_purchase_difference_payload_v1(bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text,text,boolean)
  from public, anon, authenticated, service_role;
revoke all on function public.ledger_sheet_source_id_v1(text) from public, anon, authenticated, service_role;
revoke all on function public.ledger_sheet_source_guard_v1() from public, anon, authenticated, service_role;
revoke all on function public.ledger_purchase_difference_state_v1(uuid) from public, anon, authenticated, service_role;
revoke all on function public.ledger_settle_purchase_difference_v1(uuid,bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text,text,boolean,bigint)
  from public, anon, authenticated;
revoke all on function public.ledger_purchase_difference_settlement_status_v1(uuid,bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text,text,boolean,bigint)
  from public, anon, authenticated;
grant execute on function public.ledger_settle_purchase_difference_v1(uuid,bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text,text,boolean,bigint)
  to service_role;
grant execute on function public.ledger_purchase_difference_settlement_status_v1(uuid,bigint,date,bigint[],numeric,numeric,bigint,timestamptz,bigint,text,text,text,boolean,bigint)
  to service_role;
commit;
