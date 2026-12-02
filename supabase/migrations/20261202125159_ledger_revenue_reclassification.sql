-- BABA-LEDGER-REVENUE-01: append-only revenue classification, independent of fund movements.
begin;

create schema ledger_revenue_private;
revoke all on schema ledger_revenue_private from public, anon, authenticated, service_role;

create table ledger_revenue_private.events (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  actor_user_id bigint not null references public.users(id) on delete restrict,
  transaction_id bigint not null,
  month date not null,
  kind text not null check (kind in ('apply', 'reverse')),
  reverses_id bigint unique references ledger_revenue_private.events(id) on delete restrict,
  request_payload jsonb not null,
  data jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  check ((kind = 'reverse') = (reverses_id is not null))
);
create index ledger_revenue_events_month_idx on ledger_revenue_private.events(month, id);
create index ledger_revenue_events_transaction_idx on ledger_revenue_private.events(transaction_id, id);
create index ledger_revenue_events_linked_idx on ledger_revenue_private.events
  using gin ((data->'linked') jsonb_path_ops) where kind = 'apply';

-- Active claims are derived state. Every release is paired with an immutable reversal.
create table ledger_revenue_private.claims (
  transaction_id bigint primary key,
  apply_id bigint not null references ledger_revenue_private.events(id) on delete restrict
);
create index ledger_revenue_claims_apply_idx on ledger_revenue_private.claims(apply_id);
create table ledger_revenue_private.evidence_claims (
  evidence_key text primary key,
  apply_id bigint not null references ledger_revenue_private.events(id) on delete restrict
);
create index ledger_revenue_evidence_claims_apply_idx on ledger_revenue_private.evidence_claims(apply_id);

create function ledger_revenue_private.immutable_event() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  raise check_violation using message = 'LEDGER_REVENUE_RECLASS_IMMUTABLE_EVENT';
end $$;
create trigger ledger_revenue_immutable before update or delete or truncate
on ledger_revenue_private.events for each statement execute function ledger_revenue_private.immutable_event();

create function ledger_revenue_private.normalized_evidence(p_evidence text) returns text
language sql immutable strict set search_path = pg_catalog as $$
  select lower(btrim(regexp_replace(p_evidence, '[[:space:]]+', ' ', 'g')));
$$;

create function ledger_revenue_private.known_pos_reference(p_date date, p_evidence text) returns boolean
language sql stable set search_path = pg_catalog as $$
  select coalesce(p_evidence ~* '(^|[^[:alnum:]_])(pos|cukcuk)([[:space:]]+(receipt|ref|invoice))?[[:space:]]*[:#]', false)
     or exists (
       select 1 from public.pos_sales_receipts r
       where r.business_date = p_date
         and exists (
           select 1 from unnest(array[r.ref_id, r.ref_no]) ref
           where ref is not null and btrim(ref) <> '' and (
             ledger_revenue_private.normalized_evidence(ref) = ledger_revenue_private.normalized_evidence(p_evidence)
             or (length(ref) >= 6 and lower(ref) in (
               select token from regexp_split_to_table(lower(p_evidence), '[^[:alnum:]_-]+') token
             ))
           )
         )
     );
$$;

create function ledger_revenue_private.pos_matches(p_date date, p_amount numeric) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(jsonb_build_object('receiptId', r.id, 'reference', r.ref_no,
    'businessDate', p_date, 'amount', p_amount) order by r.id), '[]'::jsonb)
  from (
    select id, ref_no from public.pos_sales_receipts
    where business_date = p_date and final_amount = p_amount
      and payment_status = 3 and is_canceled is not true and p_amount > 0
    order by id limit 20
  ) r;
$$;

create function ledger_revenue_private.closed_month(p_month date) returns boolean
language sql stable set search_path = pg_catalog as $$
  select exists (select 1 from public.ledger_month_closures where month = p_month);
$$;

create function ledger_revenue_private.lock_month(p_month date) returns void
language plpgsql set search_path = pg_catalog as $$
declare
  v_legacy_key integer := hashtext('ledger_month_close:' || to_char(p_month, 'YYYY-MM'));
begin
  loop
    begin
      perform pg_advisory_xact_lock(hashtext('ledger_month_close'), hashtext(p_month::text));
      if pg_try_advisory_xact_lock(v_legacy_key) then return; end if;
      -- Payroll-aware close already holds the legacy lock when it waits on the
      -- canonical lock. Roll back this acquisition before waiting for legacy.
      raise sqlstate 'BR001';
    exception when sqlstate 'BR001' then null;
    end;
    begin
      perform pg_advisory_xact_lock(v_legacy_key);
      raise sqlstate 'BR001';
    exception when sqlstate 'BR001' then null;
    end;
  end loop;
end $$;

create function ledger_revenue_private.source_blocker(
  p_tx public.ledger_transactions, p_linked boolean
) returns text language plpgsql stable set search_path = pg_catalog as $$
declare
  v_check public.ledger_transactions := p_tx;
begin
  if p_tx.source_type = 'pos_sales_daily_payment' or p_tx.type = 'sales'
    or ledger_revenue_private.known_pos_reference(p_tx.business_date, p_tx.source_key)
    or ledger_revenue_private.known_pos_reference(p_tx.business_date, p_tx.memo)
    or ledger_revenue_private.known_pos_reference(p_tx.business_date, to_jsonb(p_tx)->'display_snapshot'->>'titleOverride')
  then return 'known_pos_reference'; end if;

  if p_tx.status <> 'confirmed' or p_tx.source_type <> 'manual'
    or p_tx.economic_effect_sign <> 1
    or (p_tx.source_key is not null and p_tx.source_key !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
    or (p_linked and p_tx.type <> 'balance_adjustment')
    or (not p_linked and p_tx.type not in ('balance_adjustment', 'income'))
    or (p_tx.type = 'income' and not exists (
      select 1 from public.ledger_categories c where c.id = p_tx.category_id
      and c.kind = 'income' and c.name = '기타 수입'
    ))
    or (p_tx.recognition_month is not null and p_tx.recognition_month <> date_trunc('month', p_tx.business_date)::date)
  then return 'unsupported_transaction'; end if;

  -- Reuse the existing manual guard for metadata, corrections, and module-owned references.
  -- A plain balance adjustment uses the same protection as ordinary manual income.
  v_check.type := 'income';
  return public.ledger_manual_transaction_blocker_v1(v_check);
end $$;

create function ledger_revenue_private.movement(p_transaction_id bigint, p_signed_amount numeric)
returns jsonb language sql stable set search_path = pg_catalog as $$
  select case when count(*) = 1 and bool_and(m.amount = p_signed_amount and f.is_business_fund
      and f.type in ('cash', 'bank', 'personal_custody')) then
    jsonb_build_object('id', min(m.id), 'accountId', min(m.fund_account_id), 'amount', p_signed_amount)
  end
  from public.ledger_movements m join public.ledger_fund_accounts f on f.id = m.fund_account_id
  where m.transaction_id = p_transaction_id;
$$;

-- Source writes and classification serialize on the parent ledger row. A movement write
-- takes the parent lock even when the source has no claim yet, closing the insert race.
create function ledger_revenue_private.protect_source() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_ids bigint[];
begin
  if tg_table_name = 'ledger_movements' then
    v_ids := case tg_op when 'INSERT' then array[new.transaction_id]
      when 'DELETE' then array[old.transaction_id] else array[old.transaction_id, new.transaction_id] end;
    perform 1 from public.ledger_transactions where id = any(v_ids)
      and source_type = 'manual' and type in ('balance_adjustment', 'income') order by id for update;
  elsif tg_op = 'INSERT' then
    if new.correction_of_id is null then return new; end if;
    v_ids := array[new.correction_of_id];
    perform 1 from public.ledger_transactions where id = any(v_ids) for update;
  else
    v_ids := case tg_op when 'DELETE' then array[old.id]
      else array[old.id, case when new.correction_of_id is distinct from old.correction_of_id
        then new.correction_of_id end] end;
    if tg_op = 'UPDATE' and v_ids[2] is not null then
      perform 1 from public.ledger_transactions where id = v_ids[2] for update;
    end if;
  end if;
  if exists (select 1 from ledger_revenue_private.claims where transaction_id = any(v_ids)) then
    raise check_violation using message = 'LEDGER_REVENUE_RECLASS_ACTIVE_SOURCE';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
create trigger ledger_revenue_protect_transactions before insert or update or delete
on public.ledger_transactions for each row execute function ledger_revenue_private.protect_source();
create trigger ledger_revenue_protect_movements before insert or update or delete
on public.ledger_movements for each row execute function ledger_revenue_private.protect_source();

create function ledger_revenue_private.event_result(p_event ledger_revenue_private.events, p_replayed boolean)
returns jsonb language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object(
    'status', case p_event.kind when 'apply' then 'applied' else 'reversed' end,
    'reclassificationId', coalesce(p_event.reverses_id, p_event.id),
    'eventId', p_event.id, 'transactionId', p_event.transaction_id, 'replayed', p_replayed
  ) || p_event.data - 'before';
$$;

create function ledger_revenue_private.valid_evidence(p_evidence text)
returns boolean language sql immutable set search_path = pg_catalog as $$
  select coalesce(length(ledger_revenue_private.normalized_evidence(p_evidence)) > 0
    and length(p_evidence) <= 1000, false);
$$;

create function ledger_revenue_private.source_version(p_tx public.ledger_transactions)
returns text language sql stable set search_path = pg_catalog as $$
  select md5(jsonb_build_array('ledger-revenue-source-v1', p_tx.id,
    extract(epoch from p_tx.updated_at), p_tx.amount,
    coalesce(jsonb_agg(jsonb_build_array(m.id, m.fund_account_id, m.amount)
      order by m.id) filter (where m.id is not null), '[]'::jsonb))::text)
  from public.ledger_movements m where m.transaction_id = p_tx.id;
$$;

create function public.ledger_revenue_reclass_apply_v1(p_actor_user_id bigint, p_request_id uuid, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog set timezone = 'UTC' as $$
declare
  v_existing ledger_revenue_private.events;
  v_saved ledger_revenue_private.events;
  v_tx public.ledger_transactions;
  v_anchor public.ledger_transactions;
  v_id bigint;
  v_ids bigint[];
  v_link_ids bigint[] := '{}';
  v_link_count int;
  v_item jsonb;
  v_links jsonb := '[]';
  v_linked jsonb := '[]';
  v_before jsonb := '[]';
  v_move jsonb;
  v_anchor_move jsonb;
  v_date date;
  v_month date;
  v_sales numeric;
  v_switch numeric;
  v_anchor_sales numeric;
  v_link_sales numeric;
  v_linked_sales numeric := 0;
  v_outflow numeric := 0;
  v_evidence text;
  v_link_evidence text;
  v_evidence_key text;
  v_keys text[];
  v_reason text;
  v_blocker text;
  v_data jsonb;
begin
  if not public.ledger_owner_role_v1(p_actor_user_id) then return jsonb_build_object('status', 'forbidden'); end if;
  if p_request_id is null or jsonb_typeof(p_payload) is distinct from 'object' then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  perform pg_advisory_xact_lock(hashtext('ledger_revenue_reclass_request'), hashtext(p_request_id::text));
  select * into v_existing from ledger_revenue_private.events where request_id = p_request_id;
  if found then
    if v_existing.kind = 'apply' and v_existing.actor_user_id = p_actor_user_id and v_existing.request_payload = p_payload then
      return ledger_revenue_private.event_result(v_existing, true);
    end if;
    return jsonb_build_object('status', 'request_conflict');
  end if;
  if exists (select 1 from jsonb_object_keys(p_payload) k where k not in
      ('transactionId', 'expectedVersion', 'businessDate', 'salesAmount', 'paymentSwitchAmount', 'evidence', 'reason', 'linked'))
    or jsonb_typeof(p_payload->'expectedVersion') is distinct from 'string'
    or coalesce(p_payload->>'expectedVersion', '') !~ '^[0-9a-f]{32}$'
    or jsonb_typeof(p_payload->'evidence') is distinct from 'string'
    or jsonb_typeof(p_payload->'reason') is distinct from 'string'
    or coalesce(p_payload->>'businessDate', '') !~ '^\d{4}-\d{2}-\d{2}$'
    or coalesce(p_payload->>'transactionId', '') !~ '^[1-9][0-9]*$'
    or coalesce(p_payload->>'salesAmount', '') !~ '^[0-9]{1,16}$'
    or coalesce(p_payload->>'paymentSwitchAmount', '') !~ '^[0-9]{1,16}$'
    or not ledger_revenue_private.valid_evidence(p_payload->>'evidence')
    or nullif(ledger_revenue_private.normalized_evidence(p_payload->>'reason'), '') is null
    or length(p_payload->>'reason') > 500
  then return jsonb_build_object('status', 'invalid_input'); end if;
  v_links := coalesce(p_payload->'linked', '[]'::jsonb);
  if jsonb_typeof(v_links) <> 'array' then return jsonb_build_object('status', 'invalid_input'); end if;
  v_link_count := jsonb_array_length(v_links);
  if v_link_count > 8 then return jsonb_build_object('status', 'invalid_input'); end if;

  v_id := (p_payload->>'transactionId')::bigint;
  v_date := (p_payload->>'businessDate')::date;
  v_month := date_trunc('month', v_date)::date;
  v_sales := (p_payload->>'salesAmount')::numeric;
  v_switch := (p_payload->>'paymentSwitchAmount')::numeric;
  v_evidence := btrim(p_payload->>'evidence');
  v_reason := btrim(p_payload->>'reason');
  v_keys := array[ledger_revenue_private.normalized_evidence(v_evidence)];
  if v_sales <= 0 then return jsonb_build_object('status', 'invalid_input'); end if;
  for v_item in select value from jsonb_array_elements(v_links) loop
    if jsonb_typeof(v_item) <> 'object'
      or coalesce(v_item->>'transactionId', '') !~ '^[1-9][0-9]*$'
      or jsonb_typeof(v_item->'expectedVersion') is distinct from 'string'
      or coalesce(v_item->>'expectedVersion', '') !~ '^[0-9a-f]{32}$'
      or (v_item ? 'salesAmount' and coalesce(v_item->>'salesAmount', '') !~ '^[0-9]{1,16}$')
      or (v_item ? 'salesEvidence' and jsonb_typeof(v_item->'salesEvidence') is distinct from 'string')
    then return jsonb_build_object('status', 'invalid_input'); end if;
    if exists (select 1 from jsonb_object_keys(v_item) k where k not in
      ('transactionId', 'expectedVersion', 'salesAmount', 'salesEvidence'))
    then return jsonb_build_object('status', 'invalid_input'); end if;
    if (v_item->>'transactionId')::bigint = any(array_append(v_link_ids, v_id)) then
      return jsonb_build_object('status', 'duplicate_transaction');
    end if;
    v_link_ids := array_append(v_link_ids, (v_item->>'transactionId')::bigint);
    v_link_sales := coalesce((v_item->>'salesAmount')::numeric, 0);
    v_link_evidence := v_item->>'salesEvidence';
    if v_link_sales > 0 then
      if not ledger_revenue_private.valid_evidence(v_link_evidence) then
        return jsonb_build_object('status', 'linked_evidence_required');
      end if;
      v_evidence_key := ledger_revenue_private.normalized_evidence(v_link_evidence);
      if v_evidence_key = any(v_keys) then return jsonb_build_object('status', 'duplicate_evidence'); end if;
      v_keys := array_append(v_keys, v_evidence_key);
    elsif v_link_evidence is not null then
      return jsonb_build_object('status', 'invalid_input');
    end if;
    v_linked_sales := v_linked_sales + v_link_sales;
  end loop;
  v_anchor_sales := v_sales - v_linked_sales;
  if v_anchor_sales < 0 then return jsonb_build_object('status', 'invalid_input'); end if;

  perform ledger_revenue_private.lock_month(v_month);
  if ledger_revenue_private.closed_month(v_month) then return jsonb_build_object('status', 'month_closed'); end if;
  v_ids := array_prepend(v_id, v_link_ids);
  perform 1 from public.ledger_transactions where id = any(v_ids) order by id for update;
  select * into v_anchor from public.ledger_transactions where id = v_id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if date_trunc('month', v_anchor.business_date)::date <> v_month then
    return jsonb_build_object('status', 'business_date_mismatch');
  end if;
  if ledger_revenue_private.source_version(v_anchor) is distinct from p_payload->>'expectedVersion' then
    return jsonb_build_object('status', 'stale', 'transactionId', v_id);
  end if;
  if exists (select 1 from ledger_revenue_private.claims where transaction_id = any(v_ids)) then
    return jsonb_build_object('status', 'already_active');
  end if;
  v_blocker := ledger_revenue_private.source_blocker(v_anchor, false);
  if v_blocker is not null then return jsonb_build_object('status', v_blocker, 'transactionId', v_id); end if;
  if ledger_revenue_private.known_pos_reference(v_date, v_evidence)
    or (v_date <> v_anchor.business_date and ledger_revenue_private.known_pos_reference(v_anchor.business_date, v_evidence))
  then
    return jsonb_build_object('status', 'known_pos_reference', 'transactionId', v_id);
  end if;
  if v_anchor.type = 'income' and (v_switch <> 0 or v_link_count <> 0) then
    return jsonb_build_object('status', 'income_sales_only');
  end if;
  v_anchor_move := ledger_revenue_private.movement(v_id, v_anchor.amount);
  if v_anchor_move is null then return jsonb_build_object('status', 'invalid_movements', 'transactionId', v_id); end if;
  if v_anchor_sales + v_switch > v_anchor.amount then
    return jsonb_build_object('status', 'allocation_exceeds_gross', 'grossAmount', v_anchor.amount,
      'anchorSalesAmount', v_anchor_sales, 'paymentSwitchAmount', v_switch);
  end if;
  if (v_switch > 0) <> (v_link_count > 0) then
    return jsonb_build_object('status', 'switch_links_required');
  end if;
  v_before := jsonb_build_array(jsonb_build_object('transaction', to_jsonb(v_anchor), 'movement', v_anchor_move));

  for v_item in select value from jsonb_array_elements(v_links) order by (value->>'transactionId')::bigint loop
    select * into v_tx from public.ledger_transactions where id = (v_item->>'transactionId')::bigint;
    if not found then return jsonb_build_object('status', 'not_found', 'transactionId', (v_item->>'transactionId')::bigint); end if;
    if ledger_revenue_private.source_version(v_tx) is distinct from v_item->>'expectedVersion' then
      return jsonb_build_object('status', 'stale', 'transactionId', v_tx.id);
    end if;
    v_link_sales := coalesce((v_item->>'salesAmount')::numeric, 0);
    v_link_evidence := btrim(v_item->>'salesEvidence');
    if date_trunc('month', v_tx.business_date)::date <> v_month then
      return jsonb_build_object('status', 'business_date_mismatch', 'transactionId', v_tx.id);
    end if;
    v_blocker := ledger_revenue_private.source_blocker(v_tx, true);
    if v_blocker is not null then return jsonb_build_object('status', v_blocker, 'transactionId', v_tx.id); end if;
    if ledger_revenue_private.known_pos_reference(v_tx.business_date, v_link_evidence) then
      return jsonb_build_object('status', 'known_pos_reference', 'transactionId', v_tx.id);
    end if;
    v_move := ledger_revenue_private.movement(v_tx.id, -v_tx.amount);
    if v_move is null then return jsonb_build_object('status', 'invalid_movements', 'transactionId', v_tx.id); end if;
    if v_move->'accountId' = v_anchor_move->'accountId' then
      return jsonb_build_object('status', 'same_switch_account', 'transactionId', v_tx.id);
    end if;
    v_outflow := v_outflow + v_tx.amount;
    v_linked := v_linked || jsonb_build_array(jsonb_build_object('transactionId', v_tx.id,
      'businessDate', v_tx.business_date, 'salesAmount', v_link_sales, 'salesEvidence', v_link_evidence,
      'debitAmount', v_tx.amount, 'accountId', v_move->'accountId', 'movementId', v_move->'id',
      'paymentSwitchAmount', v_tx.amount + v_link_sales));
    v_before := v_before || jsonb_build_array(jsonb_build_object('transaction', to_jsonb(v_tx), 'movement', v_move));
  end loop;
  if v_outflow + v_linked_sales > v_switch then
    return jsonb_build_object('status', 'linked_switch_exceeds_allocation',
      'linkedSwitchAmount', v_outflow + v_linked_sales, 'paymentSwitchAmount', v_switch);
  end if;

  -- Serialize cross-month claims for the same evidence and verify before recording an event.
  for v_evidence_key in select key from unnest(v_keys) key order by key collate "C" loop
    perform pg_advisory_xact_lock(hashtext('ledger_revenue_reclass_evidence'), hashtext(v_evidence_key));
  end loop;
  if exists (select 1 from ledger_revenue_private.evidence_claims where evidence_key = any(v_keys)) then
    return jsonb_build_object('status', 'duplicate_evidence');
  end if;
  v_data := jsonb_build_object(
    'transactionId', v_id, 'originalType', v_anchor.type, 'targetType', 'sales',
    'businessDate', v_date, 'originalBusinessDate', v_anchor.business_date, 'recognitionMonth', v_month,
    'originalRecognitionMonth', v_anchor.recognition_month, 'sourceRecognitionMonth', v_anchor.recognition_month,
    'grossAmount', v_anchor.amount,
    'accountId', v_anchor_move->'accountId', 'anchorSalesAmount', v_anchor_sales, 'linkedSalesAmount', v_linked_sales,
    'salesAmount', v_sales, 'paymentSwitchAmount', v_switch, 'remainingAmount', v_anchor.amount - v_anchor_sales - v_switch,
    'linkedOutflowAmount', v_outflow, 'reconciliationDifference', v_anchor.amount - v_sales - v_outflow,
    'evidence', v_evidence, 'reason', v_reason, 'linked', v_linked, 'before', v_before);
  insert into ledger_revenue_private.events(request_id, actor_user_id, transaction_id, month, kind, request_payload, data)
  values (p_request_id, p_actor_user_id, v_id, v_month, 'apply', p_payload, v_data)
  returning * into v_saved;
  insert into ledger_revenue_private.claims select unnest(v_ids), v_saved.id;
  insert into ledger_revenue_private.evidence_claims select unnest(v_keys), v_saved.id;
  insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, after_snapshot, reason)
  values (p_actor_user_id, 'revenue_reclassification_applied', 'revenue_reclassification', v_saved.id,
    ledger_revenue_private.event_result(v_saved, false), v_reason);
  return ledger_revenue_private.event_result(v_saved, false);
exception
  when invalid_text_representation or datetime_field_overflow or invalid_datetime_format or numeric_value_out_of_range then
    return jsonb_build_object('status', 'invalid_input');
end $$;

create function public.ledger_revenue_reclass_reverse_v1(
  p_actor_user_id bigint, p_request_id uuid, p_transaction_id bigint, p_reclassification_id bigint, p_reason text
) returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_original ledger_revenue_private.events;
  v_existing ledger_revenue_private.events;
  v_saved ledger_revenue_private.events;
  v_reason text := btrim(p_reason);
  v_payload jsonb;
begin
  if not public.ledger_owner_role_v1(p_actor_user_id) then return jsonb_build_object('status', 'forbidden'); end if;
  if p_request_id is null or coalesce(p_transaction_id, 0) <= 0 or coalesce(p_reclassification_id, 0) <= 0
    or nullif(ledger_revenue_private.normalized_evidence(v_reason), '') is null or length(p_reason) > 500
  then return jsonb_build_object('status', 'invalid_input'); end if;
  v_payload := jsonb_build_object('transactionId', p_transaction_id, 'reclassificationId', p_reclassification_id, 'reason', v_reason);
  perform pg_advisory_xact_lock(hashtext('ledger_revenue_reclass_request'), hashtext(p_request_id::text));
  select * into v_existing from ledger_revenue_private.events where request_id = p_request_id;
  if found then
    if v_existing.kind = 'reverse' and v_existing.actor_user_id = p_actor_user_id and v_existing.request_payload = v_payload then
      return ledger_revenue_private.event_result(v_existing, true);
    end if;
    return jsonb_build_object('status', 'request_conflict');
  end if;

  select * into v_original from ledger_revenue_private.events
    where id = p_reclassification_id and kind = 'apply' and transaction_id = p_transaction_id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  perform ledger_revenue_private.lock_month(v_original.month);
  if ledger_revenue_private.closed_month(v_original.month) then return jsonb_build_object('status', 'month_closed'); end if;
  if exists (select 1 from ledger_revenue_private.events where reverses_id = v_original.id) then
    return jsonb_build_object('status', 'already_reversed');
  end if;

  insert into ledger_revenue_private.events(request_id, actor_user_id, transaction_id, month, kind, reverses_id, request_payload, data)
  values (p_request_id, p_actor_user_id, p_transaction_id, v_original.month, 'reverse', v_original.id, v_payload,
    jsonb_build_object('reason', v_reason))
  returning * into v_saved;
  delete from ledger_revenue_private.claims where apply_id = v_original.id;
  delete from ledger_revenue_private.evidence_claims where apply_id = v_original.id;
  insert into public.ledger_audit_logs(actor_user_id, action, entity_type, entity_id, before_snapshot, after_snapshot, reason)
  values (p_actor_user_id, 'revenue_reclassification_reversed', 'revenue_reclassification', v_original.id,
    ledger_revenue_private.event_result(v_original, false), ledger_revenue_private.event_result(v_saved, false), v_reason);
  return ledger_revenue_private.event_result(v_saved, false);
end $$;

create function ledger_revenue_private.event_pos_matches(p_data jsonb) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(m.match order by m.transaction_id, m.match->'receiptId'), '[]'::jsonb)
  from (
    select (p_data->>'transactionId')::bigint as transaction_id, p_data->>'businessDate' as business_date,
      (p_data->>'anchorSalesAmount')::numeric as amount
    union all
    select (p_data->>'transactionId')::bigint, p_data->>'businessDate', (p_data->>'salesAmount')::numeric
    where p_data->'salesAmount' <> p_data->'anchorSalesAmount'
    union all
    select (value->>'transactionId')::bigint, value->>'businessDate', (value->>'salesAmount')::numeric
    from jsonb_array_elements(p_data->'linked')
  ) sale
  cross join lateral jsonb_array_elements(ledger_revenue_private.pos_matches(sale.business_date::date, sale.amount)) r
  cross join lateral (select sale.transaction_id, r.value || jsonb_build_object('transactionId', sale.transaction_id) as match) m;
$$;

create function public.ledger_revenue_reclass_detail_v1(p_actor_user_id bigint, p_transaction_id bigint)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog set timezone = 'UTC' as $$
declare
  v_tx public.ledger_transactions;
  v_active ledger_revenue_private.events;
  v_history jsonb;
  v_blocker text;
  v_matches jsonb;
  v_month date;
  v_closed boolean;
  v_linked_eligible boolean;
  v_version text;
  v_role text;
  v_gross numeric;
  v_allocated numeric := 0;
begin
  if not public.ledger_owner_role_v1(p_actor_user_id) then return jsonb_build_object('status', 'forbidden'); end if;
  select * into v_tx from public.ledger_transactions where id = p_transaction_id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;

  select e.* into v_active from ledger_revenue_private.claims c
  join ledger_revenue_private.events e on e.id = c.apply_id where c.transaction_id = p_transaction_id;
  v_month := date_trunc('month', v_tx.business_date)::date;
  v_closed := ledger_revenue_private.closed_month(v_month);
  v_version := ledger_revenue_private.source_version(v_tx);
  select coalesce(jsonb_agg((a.data - 'before') || jsonb_build_object(
    'reclassificationId', a.id,
    'status', case when r.id is null then 'active' else 'reversed' end,
    'canReverse', r.id is null and a.transaction_id = p_transaction_id and not v_closed,
    'actorUserId', a.actor_user_id, 'createdAt', a.created_at,
    'reversalEventId', r.id, 'reversalReason', r.data->>'reason',
    'reversedBy', r.actor_user_id, 'reversedAt', r.created_at) order by a.id desc), '[]'::jsonb) into v_history
  from ledger_revenue_private.events a
  left join ledger_revenue_private.events r on r.reverses_id = a.id
  where a.kind = 'apply' and (a.transaction_id = p_transaction_id or
    (a.data->'linked') @> jsonb_build_array(jsonb_build_object('transactionId', p_transaction_id)));

  v_gross := case when ledger_revenue_private.movement(v_tx.id, v_tx.amount) is not null then v_tx.amount else 0 end;
  v_linked_eligible := not v_closed and v_active.id is null
    and ledger_revenue_private.source_blocker(v_tx, true) is null
    and ledger_revenue_private.movement(v_tx.id, -v_tx.amount) is not null;
  if v_active.id is not null then
    v_role := case when v_active.transaction_id = p_transaction_id then 'anchor' else 'linked' end;
    if v_role = 'anchor' then
      v_allocated := (v_active.data->>'anchorSalesAmount')::numeric + (v_active.data->>'paymentSwitchAmount')::numeric;
    end if;
  end if;
  if v_closed then
    v_blocker := 'month_closed';
  elsif v_active.id is not null then
    v_blocker := 'already_active';
  else
    v_blocker := ledger_revenue_private.source_blocker(v_tx, false);
    if v_blocker is null and v_gross = 0 then
      v_blocker := 'invalid_movements';
    end if;
  end if;
  v_matches := case when v_active.id is not null then ledger_revenue_private.event_pos_matches(v_active.data)
    else ledger_revenue_private.pos_matches(v_tx.business_date, v_tx.amount) end;
  return jsonb_build_object('status', 'ok', 'eligible', v_blocker is null, 'blocker', v_blocker,
    'transactionId', v_tx.id, 'version', v_version, 'expectedVersion', v_version,
    'businessDate', v_tx.business_date, 'recognitionMonth', v_month, 'originalType', v_tx.type,
    'grossReceived', v_gross, 'activeAllocated', v_allocated, 'availableAmount', case when v_blocker is null then v_gross else 0 end,
    'debitAmount', case when ledger_revenue_private.movement(v_tx.id, -v_tx.amount) is not null then v_tx.amount else 0 end,
    'role', v_role, 'linkedEligible', v_linked_eligible, 'history', v_history,
    'active', case when v_active.id is not null then ledger_revenue_private.event_result(v_active, false) end,
    'possiblePosDuplicates', v_matches);
end $$;

create function public.ledger_revenue_reclass_projection_v1(p_from date, p_to date)
returns jsonb language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(jsonb_agg((e.data - 'before' - 'reason') || jsonb_build_object('id', e.id) order by e.id), '[]'::jsonb)
  from ledger_revenue_private.events e
  where p_from <= p_to and e.kind = 'apply'
    and e.month between date_trunc('month', p_from)::date and date_trunc('month', p_to)::date
    and (e.data->>'businessDate')::date between p_from and p_to
    and not exists (select 1 from ledger_revenue_private.events r where r.reverses_id = e.id);
$$;

create function ledger_revenue_private.preflight_hash(p_month date, p_token text, p_warnings jsonb) returns text
language plpgsql stable set search_path = pg_catalog as $$
declare
  v_events jsonb;
begin
  select jsonb_agg(jsonb_build_array(id, kind, reverses_id) order by id) into v_events
  from ledger_revenue_private.events where month = p_month;
  if v_events is null then return p_token; end if;
  return md5(p_token || v_events::text || p_warnings::text)
    || md5('ledger-revenue-events:' || p_token || v_events::text);
end $$;

create function ledger_revenue_private.preflight_digest(p_month date) returns text
language sql stable set search_path = pg_catalog as $$
  select coalesce(string_agg(e.id::text, ',' order by e.id), '')
  from ledger_revenue_private.events e
  where e.month = p_month and e.kind = 'apply'
    and not exists (select 1 from ledger_revenue_private.events r where r.reverses_id = e.id);
$$;

create function ledger_revenue_private.preflight_pos_warning(p_month date) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select case when count(*) = 0 then '[]'::jsonb
    else jsonb_build_array(jsonb_build_object('code', 'REVENUE_RECLASS_POSSIBLE_POS_DUPLICATE', 'count', count(*),
      'reclassificationIds', jsonb_agg(e.id order by e.id))) end
  from ledger_revenue_private.events e
  where e.month = p_month and e.kind = 'apply'
    and not exists (select 1 from ledger_revenue_private.events r where r.reverses_id = e.id)
    and ledger_revenue_private.event_pos_matches(e.data) <> '[]'::jsonb;
$$;

-- Keep the current preflight definition (including payroll, card, and payable patches).
-- The existing close RPC recomputes it under the same advisory month lock as apply/reverse.
do $revenue_preflight$
declare
  v_def text := pg_get_functiondef('public.ledger_close_preflight_v1(date,bigint)'::regprocedure);
  v_anchor text := $anchor$return jsonb_build_object('status','ok','month',p_month,'canClose'$anchor$;
  v_patch text := $patch$
 v_warnings := v_warnings || ledger_revenue_private.preflight_pos_warning(p_month);
 v_token := ledger_revenue_private.preflight_hash(p_month, v_token, v_warnings);
 $patch$;
begin
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) then
    raise exception 'LEDGER_REVENUE_RECLASS_PREFLIGHT_SHAPE_MISMATCH';
  end if;
  execute replace(v_def, v_anchor, v_patch || replace(v_anchor, '''canClose''',
    '''revenueReclassDigest'',ledger_revenue_private.preflight_digest(p_month),''canClose'''));
end $revenue_preflight$;

revoke all on all tables in schema ledger_revenue_private from public, anon, authenticated, service_role;
revoke all on all sequences in schema ledger_revenue_private from public, anon, authenticated, service_role;
revoke execute on all functions in schema ledger_revenue_private from public, anon, authenticated, service_role;
revoke all on function public.ledger_revenue_reclass_apply_v1(bigint, uuid, jsonb),
  public.ledger_revenue_reclass_reverse_v1(bigint, uuid, bigint, bigint, text),
  public.ledger_revenue_reclass_detail_v1(bigint, bigint),
  public.ledger_revenue_reclass_projection_v1(date, date) from public, anon, authenticated;
grant execute on function public.ledger_revenue_reclass_apply_v1(bigint, uuid, jsonb),
  public.ledger_revenue_reclass_reverse_v1(bigint, uuid, bigint, bigint, text),
  public.ledger_revenue_reclass_detail_v1(bigint, bigint),
  public.ledger_revenue_reclass_projection_v1(date, date) to service_role;

commit;
