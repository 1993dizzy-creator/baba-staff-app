-- BABA-DOT-01E-F-9-C. A salary advance that the ledger sheet shows as paid but the APP is missing.
-- The rows are still written by ledger_create_payroll_advance_payment_v1. These functions add what that
-- writer does not check: which sheet entry it is, whether the APP already has it, and whether an earlier
-- request is still fully proven by the ledger.
-- Additive only: six new functions and one insert trigger. No table, existing function or row is changed.
begin;

-- One canonical request body, shared by the writer and the status read, and kept with the transaction.
create function public.ledger_sheet_payroll_advance_payload_v1(
  p_user_id bigint, p_employee_name text, p_amount numeric, p_occurred_at timestamptz, p_from_account_id bigint, p_payroll_month date,
  p_sheet_reference text, p_sheet_source_key text, p_payment_confirmed boolean, p_separate_transaction_ids bigint[], p_memo text
) returns jsonb language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object('kind', 'sheet_payroll_advance', 'userId', p_user_id, 'employeeName', btrim(p_employee_name), 'amount', p_amount,
    'occurredAt', to_char(p_occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), 'fromAccountId', p_from_account_id,
    'payrollMonth', p_payroll_month, 'sheetReference', btrim(p_sheet_reference), 'sheetSourceKey', btrim(p_sheet_source_key),
    'paymentConfirmed', p_payment_confirmed,
    'separateTransactionIds', coalesce((select jsonb_agg(distinct id order by id) from unnest(p_separate_transaction_ids) id), '[]'),
    'memo', nullif(btrim(p_memo), ''));
$$;

-- One advance as the ledger and payroll really hold it, whichever path wrote it:
--   sound      one confirmed payment, its one cash movement, its audit and the active payroll adjustment agree
--   cancelled  the same, cancelled on both sides by ledger_cancel_payroll_advance_payment_v1
--   broken     anything else
create function public.ledger_payroll_advance_pair_v1(p_adjustment_id bigint) returns text
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  a public.payroll_monthly_adjustments%rowtype; t public.ledger_transactions%rowtype; r public.ledger_transactions%rowtype;
  v_account bigint;
begin
  select * into a from public.payroll_monthly_adjustments where id = p_adjustment_id;
  if a.id is null or a.kind <> 'advance' or a.category <> 'advance' or a.payroll_month <> date_trunc('month', a.business_date)::date
    or (select count(*) from public.ledger_transactions x where x.type = 'payroll_payment' and x.source_type = 'manual'
      and x.source_snapshot->>'payrollAdjustmentId' = a.id::text) <> 1 then return 'broken'; end if;
  select * into t from public.ledger_transactions x where x.type = 'payroll_payment' and x.source_type = 'manual'
    and x.source_snapshot->>'payrollAdjustmentId' = a.id::text;
  select min(m.fund_account_id) into v_account from public.ledger_movements m where m.transaction_id = t.id;
  if (t.status = 'confirmed' and t.amount = a.amount and t.business_date = a.business_date and t.economic_effect_sign = 1
      and t.category_id is null and t.recognition_month is null and t.correction_of_id is null
      and t.source_snapshot->>'paymentKind' = 'advance' and t.source_snapshot->>'userId' = a.user_id::text
      and t.source_key like format('payroll-advance-payment:%s:user:%s:%%', to_char(a.business_date, 'YYYY-MM-DD'), a.user_id)
      and (select count(*) = 1 and bool_and(m.amount = -a.amount) from public.ledger_movements m where m.transaction_id = t.id)
      and (select count(*) = 1 and bool_and((l.after_snapshot->>'amount')::numeric = a.amount and l.after_snapshot->'payrollAdjustment'->>'id' = a.id::text)
        from public.ledger_audit_logs l where l.entity_type = 'transaction' and l.entity_id = t.id and l.action = 'payroll_advance_payment_created')
    ) is not true then return 'broken'; end if;
  if a.cancelled_at is null then
    return case when exists (select 1 from public.ledger_transactions x where x.correction_of_id = t.id) then 'broken' else 'sound' end;
  end if;
  if (select count(*) from public.ledger_transactions x where x.correction_of_id = t.id) <> 1 then return 'broken'; end if;
  select * into r from public.ledger_transactions x where x.correction_of_id = t.id;
  return case when (r.source_type = 'payroll_advance_payment_reversal' and r.status = 'confirmed' and r.amount = a.amount
      and r.economic_effect_sign = -1 and r.business_date = a.business_date
      and (select count(*) = 1 and bool_and(m.amount = a.amount and m.fund_account_id = v_account)
        from public.ledger_movements m where m.transaction_id = r.id)) is true then 'cancelled' else 'broken' end;
exception when data_exception then return 'broken'; -- a damaged record is not proof of anything
end $$;

-- What one request really is, from the rows and not from an earlier answer:
--   not_recorded  no trace of the key: never committed (or still running behind the request lock)
--   completed     a sound pair whose rows, sheet evidence and second audit match the stored request
--   cancelled     recorded, then cancelled in the ledger
--   held          anything else. Never paid again, never reported as done.
create function public.ledger_sheet_payroll_advance_state_v1(p_request_id uuid) returns text
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  a public.payroll_monthly_adjustments%rowtype; t public.ledger_transactions%rowtype; p jsonb; v_pair text; v_count integer;
begin
  select * into a from public.payroll_monthly_adjustments
    where source_type = 'manual' and source_key = 'ledger-payroll-advance:' || p_request_id::text;
  select count(*) into v_count from public.ledger_transactions x where x.type = 'payroll_payment' and x.source_type = 'manual'
    and (x.source_snapshot->>'requestId' = p_request_id::text or right(x.source_key, 36) = p_request_id::text);
  if a.id is null then return case when v_count = 0 then 'not_recorded' else 'held' end; end if;
  if v_count <> 1 then return 'held'; end if;
  v_pair := public.ledger_payroll_advance_pair_v1(a.id);
  if v_pair = 'broken' then return 'held'; end if;
  select * into t from public.ledger_transactions x where x.type = 'payroll_payment' and x.source_type = 'manual'
    and x.source_snapshot->>'payrollAdjustmentId' = a.id::text;
  p := t.source_snapshot->'sheetRequest';
  return case when (t.source_snapshot->>'requestId' = p_request_id::text and right(t.source_key, 36) = p_request_id::text
    and p->>'kind' = 'sheet_payroll_advance' and p->'paymentConfirmed' = 'true'::jsonb
    and (p->>'userId')::bigint = a.user_id and (p->>'amount')::numeric = a.amount and (p->>'payrollMonth')::date = a.payroll_month
    and to_char(t.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') = p->>'occurredAt'
    and split_part(p->>'sheetSourceKey', ':', 4) = to_char(a.business_date, 'YYYY-MM-DD')
    and t.source_snapshot->>'sheetSourceId' = public.ledger_sheet_source_id_v1(p->>'sheetSourceKey')
    and a.created_by = t.created_by
    and exists (select 1 from public.ledger_movements m where m.transaction_id = t.id and m.fund_account_id = (p->>'fromAccountId')::bigint)
    and (select count(*) = 1 and bool_and(l.after_snapshot->'sheetRequest' = p and l.actor_user_id = t.created_by
          and l.after_snapshot->>'payrollAdjustmentId' = a.id::text)
      from public.ledger_audit_logs l where l.entity_type = 'transaction' and l.entity_id = t.id and l.action = 'payroll_advance_sheet_source_recorded')
    ) is true then case v_pair when 'sound' then 'completed' else 'cancelled' end else 'held' end;
exception when data_exception then return 'held';
end $$;

-- The other direction: a manual entry or an F-9-B settlement cannot book a sheet entry that is already an
-- advance, cancelled or not. Same lock and same unique_violation answer as ledger_sheet_source_guard_v1.
create function public.ledger_sheet_advance_guard_v1() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_source_id text := case new.source_type when 'manual' then public.ledger_sheet_source_id_v1(new.source_key)
    else new.source_snapshot->>'sheetSourceId' end;
begin
  if v_source_id is null then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('ledger-sheet-source:' || v_source_id, 0));
  if exists (select 1 from public.ledger_transactions t where t.type = 'payroll_payment' and t.source_type = 'manual'
      and t.source_snapshot->>'sheetSourceId' = v_source_id) then
    raise exception using errcode = 'unique_violation', message = 'LEDGER_SHEET_SOURCE_USED';
  end if;
  return new;
end $$;

-- Named to run before the month guards: every path takes the source lock before any month lock.
create trigger ledger_a_sheet_advance_guard before insert on public.ledger_transactions
  for each row when ((new.source_type = 'manual' and new.source_key like 'sheet-entry:%')
    or (new.source_type = 'ledger_correction' and new.source_snapshot ? 'sheetSourceId'))
  execute function public.ledger_sheet_advance_guard_v1();

-- p_user_id identifies the employee; p_employee_name is the name read from the sheet and must belong to that
-- employee and to no other active one. A start-date code is not accepted as a name.
-- p_payment_confirmed: the actor's explicit statement that the sheet shows this advance as paid.
-- p_sheet_source_key: sheet-entry:<file>:<tab>:<business date>:<entry id>, as for F-9-B and fixed manual entries.
-- p_separate_transaction_ids: existing advances without sheet evidence and with the same employee, month and
-- amount, which the actor has checked to be different payments. The amount alone never decides either way.
create function public.ledger_record_sheet_payroll_advance_v1(
  p_request_id uuid, p_user_id bigint, p_employee_name text, p_amount numeric, p_occurred_at timestamptz, p_from_account_id bigint, p_payroll_month date,
  p_sheet_reference text, p_sheet_source_key text, p_payment_confirmed boolean, p_separate_transaction_ids bigint[], p_memo text, p_actor_user_id bigint
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_payload jsonb; v_state text; v_result jsonb; v_transaction public.ledger_transactions%rowtype; v_evidence jsonb; v_row record;
  v_date date := ((p_occurred_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date;
  v_month date := date_trunc('month', ((p_occurred_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours'))::date;
  v_name text := lower(regexp_replace(btrim(normalize(p_employee_name)), '\s+', ' ', 'g'));
  v_source text[]; v_source_id text := public.ledger_sheet_source_id_v1(p_sheet_source_key);
  v_cell text := substring(upper(regexp_replace(p_sheet_reference, '[[:space:]$]', '', 'g')) from '^[^!]+!([A-Z]{1,3}[1-9][0-9]{0,5})$');
  v_partial jsonb := '[]'; v_cancelled jsonb := '[]'; v_possible jsonb := '[]';
begin
  if not exists (select 1 from public.users where id = p_actor_user_id and is_active and app_login_enabled
    and lower(role::text) in ('owner', 'master')) then return '{"status":"forbidden"}'; end if;
  if p_request_id is null then return '{"status":"invalid_request_id"}'; end if;
  if p_payment_confirmed is not true then return '{"status":"confirmation_required"}'; end if;
  if p_user_id is null or nullif(v_name, '') is null or length(p_employee_name) > 200 or p_from_account_id is null or p_payroll_month is null
    or p_occurred_at is null or not isfinite(p_occurred_at)
    or p_amount is null or p_amount::text in ('NaN', 'Infinity', '-Infinity') or p_amount <= 0 or p_amount <> trunc(p_amount)
    or nullif(btrim(p_sheet_reference), '') is null or length(btrim(p_sheet_reference)) > 200
    or nullif(btrim(p_sheet_source_key), '') is null or length(btrim(p_sheet_source_key)) > 240
    or array_position(p_separate_transaction_ids, null) is not null or length(btrim(p_memo)) > 500 then
    return '{"status":"invalid_input"}';
  end if;
  v_payload := public.ledger_sheet_payroll_advance_payload_v1(p_user_id, p_employee_name, p_amount, p_occurred_at, p_from_account_id,
    p_payroll_month, p_sheet_reference, p_sheet_source_key, p_payment_confirmed, p_separate_transaction_ids, p_memo);

  -- The request lock of the existing advance writer: one key, one meaning, on both paths.
  perform pg_advisory_xact_lock(hashtextextended('ledger-payroll-advance:' || p_request_id::text, 0));
  v_state := public.ledger_sheet_payroll_advance_state_v1(p_request_id);
  if v_state <> 'not_recorded' then
    select * into v_transaction from public.ledger_transactions t where t.type = 'payroll_payment' and t.source_type = 'manual'
      and (t.source_snapshot->>'requestId' = p_request_id::text or right(t.source_key, 36) = p_request_id::text) order by t.id limit 1;
    if v_state = 'held' and (v_transaction.id is null or v_transaction.source_snapshot->'sheetRequest' = v_payload) then
      return '{"status":"evidence_mismatch"}';
    elsif v_transaction.created_by is distinct from p_actor_user_id or v_transaction.source_snapshot->'sheetRequest' is distinct from v_payload then
      return '{"status":"request_conflict"}';
    end if;
    return jsonb_build_object('status', case v_state when 'completed' then 'duplicate' else 'advance_cancelled' end, 'transactionId', v_transaction.id,
      'payrollAdjustmentId', v_transaction.source_snapshot->'payrollAdjustmentId', 'businessDate', v_transaction.business_date);
  end if;

  -- Identity of the sheet entry: file, tab, date and a stable entry id. A row or cell position is not one.
  v_source := regexp_match(btrim(p_sheet_source_key),
    '^sheet-entry:([A-Za-z0-9_-]{20,}):([A-Za-z0-9_-]+):([0-9]{4}-[0-9]{2}-[0-9]{2}):([a-z0-9][a-z0-9_-]{5,119})$');
  if v_source is null or v_source[4] !~ '[a-z]{3}'
    or v_source[4] ~ '(^|[-_])((row|line|cell|hang)[-_]?[0-9]+|[a-uw-z][0-9]{1,6}|[a-z]{2}[0-9]{1,6})($|[-_])'
    or v_cell is null then return '{"status":"sheet_source_unclear"}'; end if;
  if v_source[3] <> to_char(v_date, 'YYYY-MM-DD')
    or (v_source[2] ~ '^20[0-9]{2}(0[1-9]|1[0-2])01$' and v_source[2] <> to_char(v_month, 'YYYYMMDD')) then
    return '{"status":"sheet_source_mismatch"}';
  end if;
  if p_payroll_month <> v_month then return '{"status":"payroll_month_mismatch"}'; end if;
  if v_date > ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date then return '{"status":"business_date_mismatch"}'; end if;

  -- Source lock shared with manual entries and F-9-B, then the payroll and ledger month locks in the order payroll uses.
  perform pg_advisory_xact_lock(hashtextextended('ledger-sheet-source:' || v_source_id, 0));
  perform public.payroll_lock_months_v1(array[v_month]);
  if public.ledger_month_is_closed_v1(v_month) then return '{"status":"month_closed"}'; end if;

  if not exists (select 1 from public.users where id = p_user_id and is_active and not is_system_account) then return '{"status":"employee_not_found"}'; end if;
  select bool_or(u.id = p_user_id) as matched, bool_or(u.id <> p_user_id) as shared into v_row from public.users u
    where (u.id = p_user_id or (u.is_active and not u.is_system_account))
      and v_name in (select lower(regexp_replace(btrim(normalize(n)), '\s+', ' ', 'g')) from unnest(array[u.name, u.full_name, u.username]) n where n is not null);
  if v_row.matched is not true then return '{"status":"employee_mismatch"}'; end if;
  if v_row.shared then return '{"status":"employee_ambiguous"}'; end if;
  -- Paid employees are refused by the existing payroll trigger. An active accounting confirmation was made on
  -- the current adjustments, so it has to be ended by a person first.
  if exists (select 1 from public.payroll_accounting_confirmations where payroll_month = v_month and user_id = p_user_id and ended_at is null) then
    return '{"status":"payroll_confirmed"}';
  end if;

  select t.id, t.type into v_row from public.ledger_transactions t
    where ((t.type = 'payroll_payment' and t.source_type = 'manual') or t.source_type = 'ledger_correction')
      and (t.source_snapshot->>'sheetSourceId' = v_source_id or (t.source_snapshot->>'sheetFileId' = v_source[1]
        and t.source_snapshot->>'sheetTabId' = v_source[2] and t.source_snapshot->>'sheetCell' = v_cell))
    union all
    select t.id, t.type from public.ledger_transactions t where t.source_type = 'manual' and t.status <> 'cancelled'
      and t.source_key like 'sheet-entry:%' and public.ledger_sheet_source_id_v1(t.source_key) = v_source_id
    limit 1;
  if found then return jsonb_build_object('status', 'sheet_source_used', 'transactionId', v_row.id); end if;

  -- Advances of this employee that could be this payment: same month and amount, or a damaged one of the same day.
  for v_row in
    select a.id as adjustment_id, public.ledger_payroll_advance_pair_v1(a.id) as pair, a.payroll_month = v_month and a.amount = p_amount as same_amount,
      (select jsonb_build_object('id', t.id, 'sourced', t.source_snapshot ? 'sheetSourceId') from public.ledger_transactions t where t.type = 'payroll_payment'
        and t.source_type = 'manual' and t.source_snapshot->>'payrollAdjustmentId' = a.id::text order by t.id limit 1) as payment
    from public.payroll_monthly_adjustments a where a.user_id = p_user_id and a.kind = 'advance' and a.payroll_month = v_month
      and (a.amount = p_amount or a.business_date = v_date)
    union all
    -- A payment whose payroll side is missing.
    select null, 'broken', true, jsonb_build_object('id', t.id) from public.ledger_transactions t
    where t.type = 'payroll_payment' and t.source_type = 'manual' and t.status <> 'cancelled' and t.source_key like 'payroll-advance-payment:%'
      and split_part(t.source_key, ':', 4) = p_user_id::text and t.business_date >= v_month and t.business_date < (v_month + interval '1 month')::date
      and (t.amount = p_amount or t.business_date = v_date)
      and not exists (select 1 from public.payroll_monthly_adjustments a where a.id::text = t.source_snapshot->>'payrollAdjustmentId'
        and a.user_id = p_user_id and a.kind = 'advance' and a.payroll_month = v_month)
  loop
    if v_row.pair = 'broken' then
      v_partial := v_partial || jsonb_build_object('transactionId', v_row.payment->'id', 'payrollAdjustmentId', v_row.adjustment_id);
    elsif v_row.same_amount and not (v_row.payment->>'sourced')::boolean then
      if v_row.pair = 'cancelled' then
        v_cancelled := v_cancelled || jsonb_build_object('transactionId', v_row.payment->'id', 'payrollAdjustmentId', v_row.adjustment_id);
      elsif not coalesce((v_row.payment->>'id')::bigint = any(p_separate_transaction_ids), false) then
        v_possible := v_possible || jsonb_build_object('transactionId', v_row.payment->'id', 'payrollAdjustmentId', v_row.adjustment_id);
      end if;
    end if;
  end loop;
  if v_partial <> '[]' then return jsonb_build_object('status', 'partial_record_found', 'candidates', v_partial); end if;
  if v_cancelled <> '[]' then return jsonb_build_object('status', 'cancelled_advance_found', 'candidates', v_cancelled); end if;
  if v_possible <> '[]' then return jsonb_build_object('status', 'possible_duplicate', 'candidates', v_possible); end if;

  -- Existing writer: adjustment, payment, movement and audit, with its own eligibility, account and paid-month checks.
  v_result := public.ledger_create_payroll_advance_payment_v1(p_request_id::text, p_user_id, p_amount, p_occurred_at, p_from_account_id, p_memo, p_actor_user_id);
  if v_result->>'status' is distinct from 'created' then return coalesce(v_result, '{"status":"invalid_input"}'); end if;

  v_evidence := jsonb_build_object('sheetSourceId', v_source_id, 'sheetFileId', v_source[1], 'sheetTabId', v_source[2], 'sheetEntryId', v_source[4],
    'sheetCell', v_cell, 'sheetFiscalYear', extract(year from v_date)::int, 'paymentConfirmedBy', p_actor_user_id, 'sheetRequest', v_payload);
  update public.ledger_transactions set source_snapshot = source_snapshot || v_evidence where id = (v_result->>'transactionId')::bigint;
  insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, after_snapshot, reason)
    values (p_actor_user_id, 'payroll_advance_sheet_source_recorded', 'transaction', (v_result->>'transactionId')::bigint,
      v_evidence || jsonb_build_object('payrollAdjustmentId', v_result->'payrollAdjustmentId'), 'F-9-C ' || btrim(p_sheet_reference));
  -- Everything above commits together and proves itself, or not at all.
  if public.ledger_sheet_payroll_advance_state_v1(p_request_id) <> 'completed' then
    raise exception using errcode = 'P0001', message = 'SHEET_PAYROLL_ADVANCE_NOT_PROVEN';
  end if;
  return v_result;
end $$;

-- Read back one request after an unknown outcome; writes nothing. "unconfirmed" never means "not recorded".
-- resendable: the key left no trace, so the same key and body may be sent again.
create function public.ledger_sheet_payroll_advance_status_v1(
  p_request_id uuid, p_user_id bigint, p_employee_name text, p_amount numeric, p_occurred_at timestamptz, p_from_account_id bigint, p_payroll_month date,
  p_sheet_reference text, p_sheet_source_key text, p_payment_confirmed boolean, p_separate_transaction_ids bigint[], p_memo text, p_actor_user_id bigint
) returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  v_state text; v_transaction public.ledger_transactions%rowtype;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id and is_active and app_login_enabled
    and lower(role::text) in ('owner', 'master')) then return '{"status":"forbidden"}'; end if;
  v_state := public.ledger_sheet_payroll_advance_state_v1(p_request_id);
  if v_state = 'not_recorded' then return '{"status":"unconfirmed","resendable":true}'; end if;
  select * into v_transaction from public.ledger_transactions t where t.type = 'payroll_payment' and t.source_type = 'manual'
    and t.source_snapshot->>'requestId' = p_request_id::text limit 1;
  if v_state not in ('completed', 'cancelled') or v_transaction.created_by is distinct from p_actor_user_id
    or v_transaction.source_snapshot->'sheetRequest' is distinct from public.ledger_sheet_payroll_advance_payload_v1(p_user_id, p_employee_name, p_amount,
      p_occurred_at, p_from_account_id, p_payroll_month, p_sheet_reference, p_sheet_source_key, p_payment_confirmed, p_separate_transaction_ids, p_memo) then
    return '{"status":"unconfirmed","resendable":false}';
  end if;
  return jsonb_build_object('status', v_state, 'transactionId', v_transaction.id,
    'payrollAdjustmentId', v_transaction.source_snapshot->'payrollAdjustmentId', 'businessDate', v_transaction.business_date);
end $$;

revoke all on function public.ledger_sheet_payroll_advance_payload_v1(bigint,text,numeric,timestamptz,bigint,date,text,text,boolean,bigint[],text)
  from public, anon, authenticated, service_role;
revoke all on function public.ledger_payroll_advance_pair_v1(bigint) from public, anon, authenticated, service_role;
revoke all on function public.ledger_sheet_payroll_advance_state_v1(uuid) from public, anon, authenticated, service_role;
revoke all on function public.ledger_sheet_advance_guard_v1() from public, anon, authenticated, service_role;
revoke all on function public.ledger_record_sheet_payroll_advance_v1(uuid,bigint,text,numeric,timestamptz,bigint,date,text,text,boolean,bigint[],text,bigint)
  from public, anon, authenticated;
revoke all on function public.ledger_sheet_payroll_advance_status_v1(uuid,bigint,text,numeric,timestamptz,bigint,date,text,text,boolean,bigint[],text,bigint)
  from public, anon, authenticated;
grant execute on function public.ledger_record_sheet_payroll_advance_v1(uuid,bigint,text,numeric,timestamptz,bigint,date,text,text,boolean,bigint[],text,bigint)
  to service_role;
grant execute on function public.ledger_sheet_payroll_advance_status_v1(uuid,bigint,text,numeric,timestamptz,bigint,date,text,text,boolean,bigint[],text,bigint)
  to service_role;
commit;
