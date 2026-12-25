-- BABA-DOT-01E-F-9-C. A salary advance that the ledger sheet shows as paid but the APP is missing.
-- The rows are still written by ledger_create_payroll_advance_payment_v1. These functions add what that
-- writer does not check: which sheet entry it is, whether the APP already has it, and whether an earlier
-- request is still fully proven by the ledger. The ordinary advance form gets the same protection in front of v1.
-- Additive only: nine new functions and one insert trigger. No table, existing function or row is changed.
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

-- What the sheet reference itself says about the month: 12월, T12, Tháng 12, 2026-12, 12/2026, 202612.
-- mismatch: it names another month or year. unclear: it names several, an impossible one, or none while the
-- tab id does not carry the month either. Nothing is guessed. Same rules as sheetMonthError in the APP.
create function public.ledger_sheet_month_check_v1(p_reference text, p_tab_id text, p_month date) returns text
language plpgsql immutable set search_path = pg_catalog as $$
declare
  v_name text := lower(regexp_replace(normalize(split_part(p_reference, '!', 1)), '[[:space:]''"$]', '', 'g'));
  v_months integer[]; v_years integer[];
begin
  select array_agg(distinct m::integer) into v_months from (
    select x[1] as m from regexp_matches(v_name, '([0-9]{1,4})월', 'g') x
    union all select x[2] from regexp_matches(v_name, '(^|[^a-z])(?:tháng|thang|t)[.]?([0-9]{1,4})', 'g') x
    union all select x[1] from regexp_matches(v_name, '(?<![0-9])20[0-9]{2}[-./_년]?(0[1-9]|1[0-2]|[1-9])(?![0-9])', 'g') x
    union all select x[1] from regexp_matches(v_name, '(?<![0-9])20[0-9]{2}(0[1-9]|1[0-2])[0-3][0-9](?![0-9])', 'g') x
    union all select x[1] from regexp_matches(v_name, '(?<![0-9])(0?[1-9]|1[0-2])[-./_]20[0-9]{2}(?![0-9])', 'g') x) found;
  select array_agg(distinct y::integer) into v_years from (
    select x[1] as y from regexp_matches(v_name, '(?<![0-9])(20[0-9]{2})', 'g') x
    union all select '20' || x[1] from regexp_matches(v_name, '(?<![0-9])([0-9]{2})년', 'g') x) found;
  if cardinality(v_months) > 1 or cardinality(v_years) > 1 or v_months[1] not between 1 and 12
    or v_name ~ '(?<![0-9])[0-9]{1,2}월?[-~][0-9]{1,2}월' then return 'unclear'; end if;
  if v_months[1] <> extract(month from p_month) or v_years[1] <> extract(year from p_month) then return 'mismatch'; end if;
  return case when v_months is null and p_tab_id !~ '^20[0-9]{2}(0[1-9]|1[0-2])01$' then 'unclear' end;
end $$;

-- The sheet evidence of one request. The writer stores it and every later check rebuilds it from the request.
create function public.ledger_sheet_payroll_advance_evidence_v1(p_request jsonb, p_actor_user_id bigint) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object('sheetSourceId', public.ledger_sheet_source_id_v1(p_request->>'sheetSourceKey'),
    'sheetFileId', split_part(p_request->>'sheetSourceKey', ':', 2), 'sheetTabId', split_part(p_request->>'sheetSourceKey', ':', 3),
    'sheetEntryId', split_part(p_request->>'sheetSourceKey', ':', 5),
    'sheetCell', substring(upper(regexp_replace(p_request->>'sheetReference', '[[:space:]$]', '', 'g')) from '^[^!]+!([A-Z]{1,3}[1-9][0-9]{0,5})$'),
    'sheetFiscalYear', left(split_part(p_request->>'sheetSourceKey', ':', 4), 4)::integer,
    'paymentConfirmedBy', p_actor_user_id, 'sheetRequest', p_request);
$$;

-- One advance as the ledger and payroll really hold it, whichever path wrote it:
--   sound      one confirmed payment, its one cash movement, the active payroll adjustment and the original
--              audit agree on every key field and on each other's ids
--   cancelled  the same, and the reversal, its movement and the cancel audit agree too
--   broken     anything else
create function public.ledger_payroll_advance_pair_v1(p_adjustment_id bigint) returns text
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  a public.payroll_monthly_adjustments%rowtype; t public.ledger_transactions%rowtype; r public.ledger_transactions%rowtype;
  v_request text; v_account bigint;
begin
  select * into a from public.payroll_monthly_adjustments where id = p_adjustment_id;
  if a.id is null or (select count(*) from public.ledger_transactions x where x.type = 'payroll_payment' and x.source_type = 'manual'
      and x.source_snapshot->>'payrollAdjustmentId' = a.id::text) <> 1 then return 'broken'; end if;
  select * into t from public.ledger_transactions x where x.type = 'payroll_payment' and x.source_type = 'manual'
    and x.source_snapshot->>'payrollAdjustmentId' = a.id::text;
  v_request := t.source_snapshot->>'requestId';
  select min(m.fund_account_id) into v_account from public.ledger_movements m where m.transaction_id = t.id;
  if (a.kind = 'advance' and a.category = 'advance' and a.source_type = 'manual' and a.source_key = 'ledger-payroll-advance:' || v_request
      and a.payroll_month = date_trunc('month', a.business_date)::date and a.created_by = t.created_by
      and t.status = 'confirmed' and t.amount = a.amount and t.business_date = a.business_date and t.economic_effect_sign = 1
      and ((t.occurred_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date = t.business_date and t.confirmed_by = t.created_by
      and t.category_id is null and t.party_id is null and t.recognition_month is null and t.correction_of_id is null
      and t.source_key = format('payroll-advance-payment:%s:user:%s:%s', to_char(a.business_date, 'YYYY-MM-DD'), a.user_id, v_request)
      and t.source_snapshot @> jsonb_build_object('userId', a.user_id, 'paymentKind', 'advance', 'payrollMonth', a.payroll_month, 'payrollAdjustmentId', a.id)
      and (select count(*) = 1 and bool_and(m.amount = -a.amount) from public.ledger_movements m where m.transaction_id = t.id)
      -- The original audit holds the payment and the adjustment as they were written, before any sheet evidence.
      and (select count(*) = 1 and bool_and(l.actor_user_id = t.created_by and l.after_snapshot @> jsonb_build_object('id', t.id, 'operation_id', t.operation_id,
            'type', t.type, 'business_date', t.business_date, 'amount', t.amount, 'status', t.status, 'source_type', t.source_type, 'source_key', t.source_key,
            'created_by', t.created_by, 'confirmed_by', t.confirmed_by, 'category_id', null, 'party_id', null, 'recognition_month', null, 'correction_of_id', null,
            'payrollAdjustment', jsonb_build_object('id', a.id, 'user_id', a.user_id, 'payroll_month', a.payroll_month, 'kind', a.kind, 'category', a.category,
              'amount', a.amount, 'business_date', a.business_date, 'source_type', a.source_type, 'source_key', a.source_key, 'created_by', a.created_by, 'cancelled_at', null))
          and (l.after_snapshot->>'occurred_at')::timestamptz = t.occurred_at
          and l.after_snapshot->'source_snapshot' = t.source_snapshot - array['sheetSourceId', 'sheetFileId', 'sheetTabId', 'sheetEntryId', 'sheetCell',
            'sheetFiscalYear', 'paymentConfirmedBy', 'sheetRequest'])
        from public.ledger_audit_logs l where l.entity_type = 'transaction' and l.entity_id = t.id and l.action = 'payroll_advance_payment_created')
    ) is not true then return 'broken'; end if;
  if a.cancelled_at is null then
    return case when exists (select 1 from public.ledger_transactions x where x.correction_of_id = t.id) or exists (select 1 from public.ledger_audit_logs l
      where l.entity_type = 'transaction' and l.entity_id = t.id and l.action = 'payroll_advance_payment_cancelled') then 'broken' else 'sound' end;
  end if;
  if (select count(*) from public.ledger_transactions x where x.correction_of_id = t.id) <> 1 then return 'broken'; end if;
  select * into r from public.ledger_transactions x where x.correction_of_id = t.id;
  return case when (r.type = 'payroll_payment' and r.source_type = 'payroll_advance_payment_reversal' and r.source_key = a.source_key || ':reversal'
      and r.status = 'confirmed' and r.amount = a.amount and r.economic_effect_sign = -1 and r.business_date = a.business_date and r.occurred_at = t.occurred_at
      and r.category_id is null and r.recognition_month is null and r.created_by = a.cancelled_by and r.confirmed_by = a.cancelled_by
      and r.source_snapshot @> jsonb_build_object('originalTransactionId', t.id, 'payrollAdjustmentId', a.id, 'requestId', v_request, 'userId', a.user_id,
        'paymentKind', 'advance_cancellation', 'cancelReason', a.cancellation_reason)
      and (select count(*) = 1 and bool_and(m.amount = a.amount and m.fund_account_id = v_account) from public.ledger_movements m where m.transaction_id = r.id)
      and (select count(*) = 1 and bool_and(l.actor_user_id = a.cancelled_by and l.reason = a.cancellation_reason
          and l.before_snapshot @> jsonb_build_object('transaction', jsonb_build_object('id', t.id, 'source_key', t.source_key, 'amount', t.amount),
            'payrollAdjustment', jsonb_build_object('id', a.id, 'user_id', a.user_id, 'amount', a.amount, 'cancelled_at', null))
          and l.before_snapshot->'transaction'->'source_snapshot' = t.source_snapshot
          and l.after_snapshot @> jsonb_build_object('reversalTransactionId', r.id, 'restoredFundAccountId', v_account, 'restoredAmount', a.amount,
            'payrollAdjustment', jsonb_build_object('id', a.id, 'user_id', a.user_id, 'amount', a.amount, 'cancelled_by', a.cancelled_by, 'cancellation_reason', a.cancellation_reason))
          and (l.after_snapshot->'payrollAdjustment'->>'cancelled_at')::timestamptz = a.cancelled_at)
        from public.ledger_audit_logs l where l.entity_type = 'transaction' and l.entity_id = t.id and l.action = 'payroll_advance_payment_cancelled')
    ) is true then 'cancelled' else 'broken' end;
exception when data_exception then return 'broken'; -- a damaged record is not proof of anything
end $$;

-- What one request really is, from the rows and not from an earlier answer. Both advance paths ask this:
--   not_recorded  no payment, adjustment, reversal or audit carries the key: never committed (or still
--                 running behind the request lock)
--   completed     a sound pair, with its sheet evidence and second audit if it has any trace of a sheet request
--   cancelled     recorded, then cancelled in the ledger, and both are proven
--   held          anything else, also when only an audit is left. Never paid again, never reported as done.
create function public.ledger_sheet_payroll_advance_state_v1(p_request_id uuid) returns text
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  c_actions constant text[] := array['payroll_advance_payment_created', 'payroll_advance_sheet_source_recorded', 'payroll_advance_payment_cancelled'];
  a public.payroll_monthly_adjustments%rowtype; t public.ledger_transactions%rowtype; p jsonb; v_pair text; v_payments bigint[]; v_audits bigint[];
begin
  select * into a from public.payroll_monthly_adjustments
    where source_type = 'manual' and source_key = 'ledger-payroll-advance:' || p_request_id::text;
  select array_agg(x.id) into v_payments from public.ledger_transactions x
    where (x.type = 'payroll_payment' or x.source_snapshot->>'paymentKind' in ('advance', 'advance_cancellation'))
      and (x.source_snapshot->>'requestId' = p_request_id::text or position(p_request_id::text in x.source_key) > 0)
      and x.source_type <> 'payroll_advance_payment_reversal';
  select array_agg(distinct coalesce(l.entity_id, 0)) into v_audits from public.ledger_audit_logs l where l.action = any(c_actions)
    and p_request_id::text in (l.after_snapshot->>'requestId', l.after_snapshot->'source_snapshot'->>'requestId',
      right(l.after_snapshot->>'source_key', 36), right(l.after_snapshot->'payrollAdjustment'->>'source_key', 36),
      l.before_snapshot->'transaction'->'source_snapshot'->>'requestId');
  if a.id is null then
    return case when v_payments is null and v_audits is null and not exists (select 1 from public.ledger_transactions x
      where x.source_type = 'payroll_advance_payment_reversal' and position(p_request_id::text in x.source_key) > 0) then 'not_recorded' else 'held' end;
  end if;
  if cardinality(v_payments) is distinct from 1 or v_audits is distinct from v_payments then return 'held'; end if;
  v_pair := public.ledger_payroll_advance_pair_v1(a.id);
  if v_pair = 'broken' then return 'held'; end if;
  select * into t from public.ledger_transactions x where x.id = v_payments[1];
  if t.source_snapshot->>'payrollAdjustmentId' is distinct from a.id::text then return 'held'; end if;
  p := t.source_snapshot->'sheetRequest';
  if (p is not null or t.source_snapshot ? 'sheetSourceId' or exists (select 1 from public.ledger_audit_logs l
      where l.entity_type = 'transaction' and l.entity_id = t.id and l.action = 'payroll_advance_sheet_source_recorded'))
    and (p->>'kind' = 'sheet_payroll_advance' and p->'paymentConfirmed' = 'true'::jsonb and nullif(p->>'employeeName', '') is not null
      and (p->>'userId')::bigint = a.user_id and (p->>'amount')::numeric = a.amount and (p->>'payrollMonth')::date = a.payroll_month
      and to_char(t.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') = p->>'occurredAt'
      and split_part(p->>'sheetSourceKey', ':', 4) = to_char(a.business_date, 'YYYY-MM-DD')
      and exists (select 1 from public.ledger_movements m where m.transaction_id = t.id and m.fund_account_id = (p->>'fromAccountId')::bigint)
      and t.source_snapshot @> public.ledger_sheet_payroll_advance_evidence_v1(p, t.created_by)
      and (select count(*) = 1 and bool_and(l.actor_user_id = t.created_by and l.reason = 'F-9-C ' || (p->>'sheetReference')
          and l.after_snapshot = public.ledger_sheet_payroll_advance_evidence_v1(p, t.created_by)
            || jsonb_build_object('requestId', p_request_id, 'transactionId', t.id, 'payrollAdjustmentId', a.id))
        from public.ledger_audit_logs l where l.entity_type = 'transaction' and l.entity_id = t.id and l.action = 'payroll_advance_sheet_source_recorded')
    ) is not true then return 'held'; end if;
  return case v_pair when 'sound' then 'completed' else 'cancelled' end;
exception when data_exception then return 'held';
end $$;

-- The other direction: a manual entry or an F-9-B settlement cannot book a sheet entry that is already an
-- advance, cancelled or not. A settlement also names its cell, so another entry id does not get around it.
-- The settlement takes its source and month locks first and the cell lock here; the advance writer takes
-- the same locks in the same order.
create function public.ledger_sheet_advance_guard_v1() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s jsonb := case new.source_type when 'ledger_correction' then new.source_snapshot end;
  v_source_id text := case new.source_type when 'manual' then public.ledger_sheet_source_id_v1(new.source_key) else s->>'sheetSourceId' end;
begin
  if v_source_id is null then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('ledger-sheet-source:' || v_source_id, 0));
  if s->>'sheetCell' is not null then
    perform pg_advisory_xact_lock(hashtextextended(format('ledger-sheet-cell:%s:%s:%s', s->>'sheetFileId', s->>'sheetTabId', s->>'sheetCell'), 0));
  end if;
  if exists (select 1 from public.ledger_transactions t where t.type = 'payroll_payment' and t.source_type = 'manual'
      and (t.source_snapshot->>'sheetSourceId' = v_source_id or (t.source_snapshot->>'sheetFileId' = s->>'sheetFileId'
        and t.source_snapshot->>'sheetTabId' = s->>'sheetTabId' and t.source_snapshot->>'sheetCell' = s->>'sheetCell')))
    -- The audit alone also proves that the entry was used.
    or exists (select 1 from public.ledger_audit_logs l where l.action = 'payroll_advance_sheet_source_recorded'
      and (l.after_snapshot->>'sheetSourceId' = v_source_id or (l.after_snapshot->>'sheetFileId' = s->>'sheetFileId'
        and l.after_snapshot->>'sheetTabId' = s->>'sheetTabId' and l.after_snapshot->>'sheetCell' = s->>'sheetCell'))) then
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
  v_state := public.ledger_sheet_month_check_v1(p_sheet_reference, v_source[2], v_month);
  if v_state is not null then return jsonb_build_object('status', 'sheet_source_' || v_state); end if;
  if p_payroll_month <> v_month then return '{"status":"payroll_month_mismatch"}'; end if;
  if v_date > ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date then return '{"status":"business_date_mismatch"}'; end if;

  -- Source lock shared with manual entries and F-9-B, then the payroll and ledger month locks in the order
  -- payroll uses, then the cell lock shared with F-9-B, which takes it last as well.
  perform pg_advisory_xact_lock(hashtextextended('ledger-sheet-source:' || v_source_id, 0));
  perform public.payroll_lock_months_v1(array[v_month]);
  perform pg_advisory_xact_lock(hashtextextended(format('ledger-sheet-cell:%s:%s:%s', v_source[1], v_source[2], v_cell), 0));
  if public.ledger_month_is_closed_v1(v_month) then return '{"status":"month_closed"}'; end if;

  if not exists (select 1 from public.users where id = p_user_id and is_active and not is_system_account) then return '{"status":"employee_not_found"}'; end if;
  select bool_or(u.id = p_user_id) as matched, bool_or(u.id <> p_user_id) as shared into v_row from public.users u
    where (u.id = p_user_id or (u.is_active and not u.is_system_account))
      and v_name in (select lower(regexp_replace(btrim(normalize(n)), '\s+', ' ', 'g')) from unnest(array[u.name, u.full_name, u.username]) n where n is not null);
  if v_row.matched is not true then return '{"status":"employee_mismatch"}'; end if;
  if v_row.shared then return '{"status":"employee_ambiguous"}'; end if;
  -- v1 checks that the account is usable today; the money left it on the payment's business day.
  if exists (select 1 from public.ledger_fund_accounts where id = p_from_account_id and (active_from > v_date or active_to < v_date)) then
    return '{"status":"invalid_accounts"}';
  end if;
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
    union all
    -- The audit alone also proves that the entry was used.
    select l.entity_id, l.action from public.ledger_audit_logs l where l.action = 'payroll_advance_sheet_source_recorded'
      and (l.after_snapshot->>'sheetSourceId' = v_source_id or (l.after_snapshot->>'sheetFileId' = v_source[1]
        and l.after_snapshot->>'sheetTabId' = v_source[2] and l.after_snapshot->>'sheetCell' = v_cell))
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

  v_evidence := public.ledger_sheet_payroll_advance_evidence_v1(v_payload, p_actor_user_id);
  update public.ledger_transactions set source_snapshot = source_snapshot || v_evidence where id = (v_result->>'transactionId')::bigint;
  insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, after_snapshot, reason)
    values (p_actor_user_id, 'payroll_advance_sheet_source_recorded', 'transaction', (v_result->>'transactionId')::bigint,
      v_evidence || jsonb_build_object('requestId', p_request_id, 'transactionId', v_result->'transactionId', 'payrollAdjustmentId', v_result->'payrollAdjustmentId'), 'F-9-C ' || btrim(p_sheet_reference));
  -- Everything above commits together and proves itself, or not at all.
  if public.ledger_sheet_payroll_advance_state_v1(p_request_id) <> 'completed' then
    raise exception using errcode = 'P0001', message = 'SHEET_PAYROLL_ADVANCE_NOT_PROVEN';
  end if;
  return v_result;
end $$;

-- The ordinary advance form, in front of the unchanged ledger_create_payroll_advance_payment_v1.
-- It adds two things: a repeated key is answered as done only while the ledger proves it, and a payment that
-- may already be recorded from the ledger sheet (same employee, month and amount) waits until the actor names
-- that advance as a different payment. Two ordinary advances are treated exactly as before.
create function public.ledger_create_payroll_advance_payment_v2(
  p_request_id text, p_user_id bigint, p_amount numeric, p_occurred_at timestamptz, p_from_account_id bigint, p_memo text, p_actor_user_id bigint,
  p_separate_transaction_ids bigint[] default '{}'
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_state text; v_month date; v_facts jsonb; v_row record; v_result jsonb;
  v_partial jsonb := '[]'; v_possible jsonb := '[]'; v_named jsonb := '[]';
begin
  if not exists (select 1 from public.users where id = p_actor_user_id and is_active and app_login_enabled
    and lower(role::text) in ('owner', 'master')) then return '{"status":"forbidden"}'; end if;
  if (p_request_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and p_user_id is not null
    and p_amount > 0 and isfinite(p_occurred_at)) is true then
    perform pg_advisory_xact_lock(hashtextextended('ledger-payroll-advance:' || lower(p_request_id), 0));
    v_state := public.ledger_sheet_payroll_advance_state_v1(p_request_id::uuid);
    if v_state = 'held' then return '{"status":"evidence_mismatch"}'; end if;
    if v_state = 'cancelled' then return '{"status":"advance_cancelled"}'; end if;
    if v_state = 'not_recorded' then
      v_month := date_trunc('month', (p_occurred_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date;
      v_facts := jsonb_build_object('userId', p_user_id, 'payrollMonth', v_month, 'amount', p_amount);
      -- The month lock of v1 and of the sheet writer: whichever path is second sees the first one's rows.
      perform pg_advisory_xact_lock(hashtext('ledger_month_close:' || to_char(v_month, 'YYYY-MM')));
      for v_row in
        select q.request_id, max(q.transaction_id) as transaction_id, max(q.adjustment_id) as adjustment_id from (
          select t.source_snapshot->>'requestId' as request_id, t.id as transaction_id, (t.source_snapshot->>'payrollAdjustmentId')::bigint as adjustment_id
          from public.ledger_transactions t where t.type = 'payroll_payment' and t.source_type = 'manual' and t.source_snapshot ?| array['sheetRequest', 'sheetSourceId']
            and (t.source_snapshot->'sheetRequest' @> v_facts or (t.amount = p_amount and t.source_snapshot @> (v_facts - 'amount')))
          union all
          select l.after_snapshot->>'requestId', l.entity_id, (l.after_snapshot->>'payrollAdjustmentId')::bigint
          from public.ledger_audit_logs l where l.action = 'payroll_advance_sheet_source_recorded' and l.after_snapshot->'sheetRequest' @> v_facts) q
        group by q.request_id
      loop
        v_state := case when v_row.request_id ~ '^[0-9a-f-]{36}$' then public.ledger_sheet_payroll_advance_state_v1(v_row.request_id::uuid) else 'held' end;
        if v_state = 'completed' then
          if v_row.transaction_id = any(p_separate_transaction_ids) then v_named := v_named || to_jsonb(v_row.transaction_id);
          else v_possible := v_possible || jsonb_build_object('transactionId', v_row.transaction_id, 'payrollAdjustmentId', v_row.adjustment_id); end if;
        elsif v_state <> 'cancelled' then
          v_partial := v_partial || jsonb_build_object('transactionId', v_row.transaction_id, 'payrollAdjustmentId', v_row.adjustment_id);
        end if;
      end loop;
      if v_partial <> '[]' then return jsonb_build_object('status', 'partial_record_found', 'candidates', v_partial); end if;
      if v_possible <> '[]' then return jsonb_build_object('status', 'possible_duplicate', 'candidates', v_possible); end if;
    end if;
  end if;
  v_result := public.ledger_create_payroll_advance_payment_v1(p_request_id, p_user_id, p_amount, p_occurred_at, p_from_account_id, p_memo, p_actor_user_id);
  if v_result->>'status' = 'created' and v_named <> '[]' then
    insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, after_snapshot, reason)
      values (p_actor_user_id, 'payroll_advance_confirmed_separate', 'transaction', (v_result->>'transactionId')::bigint,
        jsonb_build_object('payrollAdjustmentId', v_result->'payrollAdjustmentId', 'separateTransactionIds', v_named), 'F-9-C 별개 지급 확인');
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
revoke all on function public.ledger_sheet_month_check_v1(text,text,date) from public, anon, authenticated, service_role;
revoke all on function public.ledger_sheet_payroll_advance_evidence_v1(jsonb,bigint) from public, anon, authenticated, service_role;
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
revoke all on function public.ledger_create_payroll_advance_payment_v2(text,bigint,numeric,timestamptz,bigint,text,bigint,bigint[])
  from public, anon, authenticated;
grant execute on function public.ledger_create_payroll_advance_payment_v2(text,bigint,numeric,timestamptz,bigint,text,bigint,bigint[])
  to service_role;
commit;
