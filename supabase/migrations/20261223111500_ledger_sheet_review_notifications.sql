-- BABA-NOTIFICATION-10A (2/2), redesigned by BABA-NOTIFICATION-10B before it was ever applied.
-- Requires 20261223110500 (applied). OPERATION ON HOLD: installing this publishes nothing.
--
-- Second source of ledger.inventory_purchase_review ("장부 검토 필요"; the code is kept for compatibility):
-- differences between the accounting sheet and the APP ledger, in every ledger area, and confirmed failures
-- of the check itself, that remain after the existing daily comparison (04:10) and its supervised re-check
-- (06:00). Those runs keep their results outside the APP, so this is the contract to hand over one run:
--
--   select notification_private.ledger_sheet_review_publish(jsonb)
--
-- * Nothing is compared, read from a sheet, scheduled or polled here and no ledger, inventory, payroll or
--   payment row is written. The run and the state of each case are recorded; the common notification
--   functions do the rest (create / observe / resolve, recipients, push queue, policies).
-- * No application role may execute it (public, anon, authenticated, service_role): no API, neither the APP
--   nor Dot can publish. Only the database owner can, in a separately approved step.
-- * The internal source check of a purchase ('work:<purchase>:<round>') is untouched; keys here are
--   'sheet:<case>:<round>'.
--
-- p_run { runId, businessDateFrom, businessDateTo, finishedAt, areas, steps, accounts, items }
--   areas     what was compared completely: purchase expense income sales card payroll transfer recurring account
--   steps     evidence per step: sheet, app, pos, postCheck
--               { status: 'ok', checkedAt, ref, count }                 ref = file/tab revision, sync run, ...
--               { status: 'failed', checkedAt, reason, attempts >= 2 }  auth timeout http_error unavailable incomplete_data
--               { status: 'not_finished', checkedAt }                   sheet only: the day is not closed in the sheet
--               { status: 'not_run' }                                   (or absent) no conclusion, no notification
--   accounts  { code, sheet, app, explained, balancedThrough }: balances; explained = part covered by items
--   items     up to 100 transactions { sourceKey, fingerprint, area, businessDate, status, confirmedAt, relation,
--               compared, attemptedAt, change, removedRef }
--     sourceKey  stable identity of the transaction (existing sourceKey, file:tab:transaction, UUID,
--                ledger-transaction:<id>); a row or cell position is refused
--     relation   { kind: inventory_log | ledger_transaction | payable | partner, id }: the real APP object. Needed
--                whenever an APP amount is stated; without one the transaction exists in the sheet only
--     compared   { field: { sheet, app } }; the difference is derived here, never declared:
--                amount, paymentStatus (paid partial unpaid), account (fund code, 'a>b' for a transfer),
--                businessDate, allocation, postings (expected / found entries; grouped and partial payments
--                count as expected), posting ({ app: failed | unknown | done }, automatic posting)
--                app: null = not found in the APP, sheet: null = not found in the sheet; never 0
--     change     proof that an older business day changed later: { kind: 'ledger_transaction' | 'inventory_log', id }
--                or { kind: 'sheet', changedAt, ref }
--
-- Complete = sheet, app and postCheck (and pos for sales / card) are 'ok', after the business day ended.
-- An incomplete run may only report failed steps and failed / unknown automatic postings; with any other
-- item or a balance it is refused as a whole.
-- A case ends only when a later complete run confirms EVERY field compared in the round (and always amount,
-- account and business date), when both sides are proven gone, when the failed step succeeds for the whole
-- failed period, or when the account balance is explained. Absence from a run changes nothing.
-- Never retroactive: the fact (end of the business day, proven later change, posting attempt, failed check,
-- end of the previous round) must lie after the type was turned ON and after sheet_review_from. Known
-- before that: 'disabled' (silent baseline). Time of the change not provable: 'held', nothing recorded.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table notification_private.ledger_sheet_review_runs (
  run_id text primary key check (run_id ~ '^[A-Za-z0-9][A-Za-z0-9:_.-]{7,99}$'),
  business_date_from date not null,
  business_date_to date not null check (business_date_to >= business_date_from),
  areas text[] not null,
  complete boolean not null,
  finished_at timestamptz not null,
  payload_hash text not null,
  result jsonb not null,
  recorded_at timestamptz not null default now()
);
create table notification_private.ledger_sheet_review_cases (
  id bigint generated always as identity primary key,
  -- transaction: the published sourceKey; 'account:<code>'; 'check:<step>'.
  source_key text not null unique,
  kind text not null check (kind in ('transaction','account','check')),
  area text,
  date_from date not null,
  date_to date not null check (date_to >= date_from),
  -- Verified purchase (original inventory log), when the relation leads to exactly one.
  root_log_id bigint,
  fingerprint text,
  -- Latest value of every field compared in the current round.
  compared jsonb not null,
  relation jsonb,
  -- The current round; before the first one: generation 0, not active.
  generation integer not null default 0 check (generation >= 0),
  active boolean not null default false,
  state text check (state in ('created','disabled')),
  occurred_at timestamptz,
  policy_revision integer,
  notification_id bigint references notification_private.notifications(id),
  -- finishedAt of the run that confirmed the end.
  cleared_at timestamptz,
  last_run_id text not null references notification_private.ledger_sheet_review_runs(run_id) deferrable initially deferred,
  last_finished_at timestamptz not null,
  recorded_at timestamptz not null default now(),
  constraint ledger_sheet_review_cases_active_check
    check (not active or (generation >= 1 and state is not null and occurred_at is not null)),
  constraint ledger_sheet_review_cases_created_check check (state is distinct from 'created' or policy_revision is not null)
);
alter table notification_private.ledger_sheet_review_runs enable row level security;
alter table notification_private.ledger_sheet_review_cases enable row level security;
-- Facts before this moment are existing work: never sent.
alter table notification_private.work_runtime add column sheet_review_from timestamptz not null default now();

create function notification_private.ledger_sheet_review_key(p_case bigint,p_generation integer) returns text
language sql immutable set search_path = pg_catalog as $$
  select 'sheet:' || p_case || ':' || p_generation
$$;

create function notification_private.ledger_sheet_review_day_end(p_date date) returns timestamptz
language sql stable set search_path = pg_catalog as $$
  select (p_date + 1 + time '03:00') at time zone 'Asia/Ho_Chi_Minh'
$$;

-- Strict text -> date / time; null when it is not one.
create function notification_private.ledger_sheet_review_date(p_value jsonb) returns date
language plpgsql immutable set search_path = pg_catalog as $$
begin
  if jsonb_typeof(p_value) is distinct from 'string' or p_value#>>'{}' !~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' then return null; end if;
  return (p_value#>>'{}')::date;
exception when datetime_field_overflow or invalid_datetime_format then return null;
end $$;
create function notification_private.ledger_sheet_review_time(p_value jsonb) returns timestamptz
language plpgsql stable set search_path = pg_catalog as $$
begin
  if jsonb_typeof(p_value) is distinct from 'string'
      or p_value#>>'{}' !~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9:.]+(Z|[+-][0-9]{2}:[0-9]{2})$' then return null; end if;
  return (p_value#>>'{}')::timestamptz;
exception when datetime_field_overflow or invalid_datetime_format then return null;
end $$;

-- Fields whose two sides differ, in display order.
create function notification_private.ledger_sheet_review_diffs(p_compared jsonb) returns text[]
language sql immutable set search_path = pg_catalog as $$
  select coalesce(array_agg(f order by n),'{}') from unnest(array['posting','postings','amount','paymentStatus',
    'account','businessDate','allocation']) with ordinality x(f,n)
  where p_compared ? f and p_compared->f->'sheet' is distinct from p_compared->f->'app'
$$;

-- The purchase a relation leads to: no row = none (not purchase work). root_log_id only when unambiguous.
create function notification_private.ledger_sheet_review_relation(p_kind text,p_id bigint)
returns table(root_log_id bigint,party_name text)
language sql stable set search_path = pg_catalog, public as $$
  with logs as (
    select coalesce(l.correction_of_inventory_log_id,l.id) root from public.inventory_logs l
      where p_kind = 'inventory_log' and l.id = p_id
  ), bookings as (
    select e.id,e.party_id,e.source_type,e.source_snapshot from public.ledger_transactions e
      where p_kind = 'ledger_transaction' and e.id = p_id
    union
    -- A payment: the purchases it pays.
    select e.id,e.party_id,e.source_type,e.source_snapshot from public.ledger_payable_allocations a
      join public.ledger_payables p on p.id = a.payable_id
      join public.ledger_transactions e on e.id = p.expense_transaction_id
      where p_kind = 'ledger_transaction' and a.payment_transaction_id = p_id
    union
    select e.id,e.party_id,e.source_type,e.source_snapshot from public.ledger_payables p
      join public.ledger_transactions e on e.id = p.expense_transaction_id
      where p_kind = 'payable' and p.id = p_id
  ), found as (
    select r.id root,coalesce(lp.name,bp.name) name from logs x
      join public.inventory_logs r on r.id = x.root and r.reason = 'purchase'
      left join public.business_partners bp on bp.id = r.purchase_supplier_partner_id
      left join public.business_partner_ledger_parties m on m.business_partner_id = bp.id
      left join public.ledger_parties lp on lp.id = m.ledger_party_id
    union all
    select case when b.source_snapshot->>'inventory_log_id' ~ '^[1-9][0-9]{0,15}$'
        then (b.source_snapshot->>'inventory_log_id')::bigint end,lp.name
      from bookings b left join public.ledger_parties lp on lp.id = b.party_id
      where b.source_type like 'inventory\_purchase\_%'
    union all
    select null,bp.name from public.business_partners bp
      where p_kind = 'partner' and bp.id = p_id and exists (select 1 from public.inventory_logs l
        where l.purchase_supplier_partner_id = bp.id and l.reason = 'purchase')
  )
  select case when count(distinct f.root) = 1 and count(*) = count(f.root) then min(f.root) end,
    case when count(distinct f.name) = 1 then min(f.name) end
  from found f having count(*) > 0
$$;

-- Validates one transaction and returns the observation. Raises SR001 with the reason.
create function notification_private.ledger_sheet_review_item(p_item jsonb,p_from date,p_to date,p_finished timestamptz) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  v_key text := p_item->>'sourceKey'; v_area text := p_item->>'area'; v_status text := p_item->>'status';
  v_date date; v_confirmed timestamptz; v_attempted timestamptz; v_changed timestamptz; v_compared jsonb := '{}'::jsonb;
  v_field record; v_s jsonb; v_a jsonb; v_kind text; v_id bigint; v_root bigint; v_party text; v_purchase boolean := false;
  v_tx public.ledger_transactions; v_tx_area text; v_diffs text[]; v_gone boolean;
begin
  if jsonb_typeof(p_item) is distinct from 'object' or exists (select 1 from jsonb_object_keys(p_item) k where k not in
      ('sourceKey','fingerprint','area','businessDate','status','confirmedAt','relation','compared','attemptedAt','change','removedRef')) then
    raise exception using errcode = 'SR001', message = 'item_shape';
  end if;
  -- Not a row or cell position in any part: positions move when the sheet is edited.
  if v_key is null or v_key !~ '^[A-Za-z0-9][A-Za-z0-9:_.-]{15,199}$' or v_key ~* '^(account|check|sheet):'
      or exists (select 1 from regexp_split_to_table(v_key,':') part
        where part ~* '^(row|r|[a-z]{1,2})[0-9]{1,6}$' and part !~ '^v[0-9]{1,2}$')
      or (v_key ~ ':[0-9]{1,6}$' and v_key !~ '^(ledger-transaction|ledger-candidate|inventory-log|payable|card-settlement):[0-9]+$') then
    raise exception using errcode = 'SR001', message = 'source_key';
  end if;
  if coalesce(p_item->>'fingerprint','') !~ '^[0-9a-f]{32,64}$' then raise exception using errcode = 'SR001', message = 'fingerprint'; end if;
  if v_area is null or v_area not in ('purchase','expense','income','sales','card','payroll','transfer','recurring') then
    raise exception using errcode = 'SR001', message = 'area';
  end if;
  v_date := notification_private.ledger_sheet_review_date(p_item->'businessDate');
  if v_date is null then raise exception using errcode = 'SR001', message = 'business_date'; end if;
  if v_date not between p_from and p_to then raise exception using errcode = 'SR001', message = 'outside_scope'; end if;
  if v_status is null or v_status not in ('mismatch','matched') then raise exception using errcode = 'SR001', message = 'status'; end if;
  -- Confirmed again in this very run, after the business day.
  v_confirmed := notification_private.ledger_sheet_review_time(p_item->'confirmedAt');
  if v_confirmed is null or v_confirmed > p_finished or v_confirmed < p_finished - interval '24 hours'
      or v_confirmed < notification_private.ledger_sheet_review_day_end(v_date) then
    raise exception using errcode = 'SR001', message = 'not_confirmed';
  end if;

  -- Compared values, each with both sides.
  if jsonb_typeof(p_item->'compared') is distinct from 'object' or p_item->'compared' = '{}'::jsonb then
    raise exception using errcode = 'SR001', message = 'compared';
  end if;
  for v_field in select key,value from jsonb_each(p_item->'compared') loop
    if jsonb_typeof(v_field.value) is distinct from 'object'
        or exists (select 1 from jsonb_object_keys(v_field.value) k where k not in ('sheet','app')) then
      raise exception using errcode = 'SR001', message = 'compared';
    end if;
    v_s := coalesce(v_field.value->'sheet','null'::jsonb); v_a := coalesce(v_field.value->'app','null'::jsonb);
    if not coalesce(case v_field.key
      when 'amount' then not exists (select 1 from (values (v_s),(v_a)) x(v) where case jsonb_typeof(v)
          when 'null' then false when 'number' then (v#>>'{}')::numeric not between 0.001 and 1000000000000 else true end)
      when 'allocation' then not exists (select 1 from (values (v_s),(v_a)) x(v) where case jsonb_typeof(v)
          when 'number' then (v#>>'{}')::numeric not between 0 and 1000000000000 else true end)
      when 'postings' then not exists (select 1 from (values (v_s),(v_a)) x(v) where v::text !~ '^[0-9]{1,2}$') and v_s <> '0'::jsonb
      when 'paymentStatus' then v_s in ('"paid"','"partial"') and v_a in ('"paid"','"partial"','"unpaid"')
      when 'businessDate' then notification_private.ledger_sheet_review_date(v_s) is not null
          and notification_private.ledger_sheet_review_date(v_a) is not null
      when 'account' then not exists (select 1 from (values (v_s),(v_a)) x(v) where jsonb_typeof(v) <> 'string'
          or v#>>'{}' !~ '^[a-z_]+(>[a-z_]+)?$' or exists (select 1 from regexp_split_to_table(v#>>'{}','>') part
            where not exists (select 1 from public.ledger_fund_accounts f where f.code = part)))
      when 'posting' then v_s = 'null'::jsonb and v_a in ('"failed"','"unknown"','"done"')
      else false end,false) then
      raise exception using errcode = 'SR001', message = 'compared_' || left(v_field.key,20);
    end if;
    if v_field.key = 'posting' then v_s := '"done"'::jsonb; end if;
    v_compared := v_compared || jsonb_build_object(v_field.key,jsonb_build_object('sheet',v_s,'app',v_a));
  end loop;
  v_diffs := notification_private.ledger_sheet_review_diffs(v_compared);
  v_gone := v_compared->'amount' = '{"sheet":null,"app":null}'::jsonb;

  -- The real APP object.
  if p_item ? 'relation' then
    v_kind := p_item->'relation'->>'kind';
    if v_kind is null or v_kind not in ('inventory_log','ledger_transaction','payable','partner')
        or coalesce(p_item->'relation'->>'id','') !~ '^[1-9][0-9]{0,15}$'
        or exists (select 1 from jsonb_object_keys(p_item->'relation') k where k not in ('kind','id')) then
      raise exception using errcode = 'SR001', message = 'relation';
    end if;
    v_id := (p_item->'relation'->>'id')::bigint;
    select root_log_id,party_name into v_root,v_party from notification_private.ledger_sheet_review_relation(v_kind,v_id);
    v_purchase := found;
    if v_kind = 'ledger_transaction' then
      select t.* into v_tx from public.ledger_transactions t where t.id = v_id;
      if not found then raise exception using errcode = 'SR001', message = 'relation'; end if;
      v_tx_area := case when v_tx.type = 'payroll_payment' or v_tx.source_type like 'payroll\_%' then 'payroll'
        when v_tx.type = 'card_settlement_deposit' or v_tx.source_type like 'card\_%' then 'card'
        when v_tx.type = 'sales' then 'sales' when v_tx.type = 'transfer' then 'transfer' end;
    elsif v_kind = 'payable' then
      if not exists (select 1 from public.ledger_payables p where p.id = v_id) then raise exception using errcode = 'SR001', message = 'relation'; end if;
    elsif not v_purchase then
      raise exception using errcode = 'SR001', message = 'relation';
    end if;
    -- The object must belong to the stated area.
    if v_purchase <> (v_area = 'purchase') or (v_tx_area is not null and v_tx_area <> v_area) then
      raise exception using errcode = 'SR001', message = 'relation_area';
    end if;
  end if;
  -- A stated APP amount needs the object it was read from; a supplier alone is none.
  if jsonb_typeof(v_compared->'amount'->'app') = 'number' and (v_kind is null or v_kind = 'partner') then
    raise exception using errcode = 'SR001', message = 'relation';
  end if;
  -- Only in the APP: a confirmed entry that really moved money, never an unpaid purchase.
  if jsonb_typeof(v_compared->'amount'->'sheet') = 'null' and not v_gone and not (coalesce(v_kind = 'ledger_transaction' and v_tx.status = 'confirmed',false)
      and exists (select 1 from public.ledger_movements m where m.transaction_id = v_id)) then
    raise exception using errcode = 'SR001', message = 'app_entry';
  end if;

  if v_status = 'matched' then
    if v_diffs <> '{}' or not v_compared ? 'amount'
        or not (v_compared ?& array['account','businessDate'] or v_gone) then
      raise exception using errcode = 'SR001', message = 'match_unproven';
    end if;
    -- Both sides gone: named evidence, and the entry it was about is no longer in force.
    if v_gone and (coalesce(p_item->>'removedRef','') !~ '^[A-Za-z0-9][A-Za-z0-9:_./-]{7,199}$'
        or coalesce(v_tx.status = 'confirmed' and not exists (select 1 from public.ledger_transactions r
          where r.correction_of_id = v_id and r.status = 'confirmed'),false)) then
      raise exception using errcode = 'SR001', message = 'removal_unproven';
    end if;
  else
    if v_diffs = '{}' then raise exception using errcode = 'SR001', message = 'no_difference'; end if;
    if 'posting' = any(v_diffs) then
      v_attempted := notification_private.ledger_sheet_review_time(p_item->'attemptedAt');
      if v_attempted is null or v_attempted > v_confirmed then raise exception using errcode = 'SR001', message = 'attempted_at'; end if;
    end if;
    if p_item ? 'change' then
      if p_item->'change'->>'kind' = 'sheet' and coalesce(p_item->'change'->>'ref','') ~ '^[A-Za-z0-9][A-Za-z0-9:_./-]{7,199}$' then
        v_changed := notification_private.ledger_sheet_review_time(p_item->'change'->'changedAt');
      elsif coalesce(p_item->'change'->>'id','') ~ '^[1-9][0-9]{0,15}$' then
        -- The time comes from the record itself: the related one, or a later correction of it.
        if p_item->'change'->>'kind' = 'ledger_transaction' and v_kind = 'ledger_transaction' then
          select t.created_at into v_changed from public.ledger_transactions t
            where t.id = (p_item->'change'->>'id')::bigint and v_id in (t.id,t.correction_of_id);
        elsif p_item->'change'->>'kind' = 'inventory_log' and v_purchase then
          select l.created_at into v_changed from public.inventory_logs l
            where l.id = (p_item->'change'->>'id')::bigint and v_root in (l.id,l.correction_of_inventory_log_id);
        end if;
      end if;
      if v_changed is null or v_changed > v_confirmed then raise exception using errcode = 'SR001', message = 'change'; end if;
    end if;
  end if;
  return jsonb_strip_nulls(jsonb_build_object('key',v_key,'kind','transaction','status',v_status,'area',v_area,'from',v_date,'to',v_date,
      'fingerprint',p_item->>'fingerprint','root',v_root,
      'party',v_party,'relation',p_item->'relation',
      'transactionId',v_tx.id,'transactionMonth',to_char(v_tx.business_date,'YYYY-MM'),
      'attemptedAt',v_attempted,'changedAt',v_changed,'changeKind',p_item->'change'->>'kind','gone',nullif(v_gone,false)))
    || jsonb_build_object('compared',v_compared);
end $$;

-- Two lines: what and why, then the values. Unknown values are named, never shown as 0.
create function notification_private.ledger_sheet_review_body(p_kind text,p_area text,p_date date,p_party text,p_compared jsonb,p_vi boolean)
returns text language plpgsql stable set search_path = pg_catalog, public as $$
declare
  c_areas constant jsonb := '{"purchase":["입고·거래처 지급","Nhập hàng, trả NCC"],"expense":["일반 운영경비","Chi phí vận hành"],
    "income":["기타 수입","Thu khác"],"sales":["POS 매출·수금","Doanh thu POS"],"card":["카드 입금·정산","Tiền thẻ"],
    "payroll":["급여 지급","Trả lương"],"transfer":["자금 이동","Chuyển quỹ"],"recurring":["정기비용","Chi phí định kỳ"]}';
  c_steps constant jsonb := '{"sheet":["회계시트 조회","Đọc sheet kế toán"],"app":["APP 장부 조회","Đọc sổ APP"],
    "pos":["POS 조회","Đọc POS"],"postCheck":["사후 재확인","Kiểm tra lại"]}';
  c_reasons constant jsonb := '{"auth":["인증 오류","lỗi đăng nhập"],"timeout":["응답 시간 초과","quá thời gian"],"http_error":["서버 오류","lỗi máy chủ"],
    "unavailable":["접속 불가","không truy cập được"],"incomplete_data":["자료 불완전","dữ liệu thiếu"]}';
  c_words constant jsonb := '{"paid":["지급","đã trả"],"partial":["부분 지급","trả một phần"],"unpaid":["미지급","chưa trả"],
    "amount":["금액","số tiền"],"paymentStatus":["지급 상태","trạng thái trả tiền"],"account":["계좌","tài khoản"],
    "businessDate":["귀속일","ngày ghi sổ"],"allocation":["배분","phân bổ"]}';
  c_accounts constant jsonb := '{"store_cash":"Tiền mặt","baba_corporate_bank":"TK công ty","card_clearing":"Thẻ chờ về",
    "cho_personal_custody":"Cho","vuong_personal_custody":"Vương"}';
  i integer := case when p_vi then 1 else 0 end;
  v_sheet constant text := case when p_vi then 'Sheet ' else '시트 ' end;
  v_diffs text[]; v_first text := ''; v_named text; v_line text; v_s jsonb; v_a jsonb; v_sum text; v_gap numeric;
begin
  if p_kind = 'check' then
    return p_date || case when p_vi then ' · Chưa đối chiếu xong sổ' else ' · 장부 검산 미완료' end || E'\n'
      || case when p_compared->>'reason' = 'not_finished' then case when p_vi then 'Bước chưa xong: chốt sheet kế toán' else '미완료 단계: 회계시트 정리' end
        else case when p_vi then 'Bước lỗi: ' else '실패 단계: ' end || (c_steps->(p_compared->>'step')->>i)
          || ' · ' || (c_reasons->(p_compared->>'reason')->>i) end;
  elsif p_kind = 'account' then
    v_gap := (p_compared->>'residual')::numeric;
    return p_date || ' · ' || (select case when p_vi then coalesce(c_accounts->>f.code,f.display_name) else f.display_name end
        from public.ledger_fund_accounts f where f.code = p_compared->>'account')
      || case when p_vi then ' · Chưa rõ nguyên nhân lệch' else ' · 차액 원인 미확인' end || E'\n'
      || v_sheet || notification_private.work_number((p_compared->>'sheet')::numeric) || '₫ / APP '
      || notification_private.work_number((p_compared->>'app')::numeric) || case when p_vi then '₫ · Lệch chưa rõ ' else '₫ · 미확인 차액 ' end
      || case when v_gap > 0 then '+' else '-' end || notification_private.work_number(abs(v_gap)) || '₫';
  end if;

  v_diffs := notification_private.ledger_sheet_review_diffs(p_compared);
  v_s := p_compared->'amount'->'sheet'; v_a := p_compared->'amount'->'app';
  v_sum := case when jsonb_typeof(v_s) = 'number' then notification_private.work_number((v_s#>>'{}')::numeric) || '₫' end;
  -- Line 1: every open difference.
  if 'posting' = any(v_diffs) then
    v_first := case when p_compared->'posting'->>'app' = 'failed' then case when p_vi then 'Tự ghi sổ lỗi' else '자동 기표 실패' end
      else case when p_vi then 'Chưa rõ kết quả gửi' else '제출 결과 미확정' end end;
  end if;
  if 'amount' = any(v_diffs) and jsonb_typeof(v_a) = 'null' then
    v_first := concat_ws(' · ',nullif(v_first,''),case when p_vi then 'Chưa ghi sổ' else '미반영' end);
    v_diffs := array_remove(v_diffs,'postings');
  elsif 'amount' = any(v_diffs) and jsonb_typeof(v_s) = 'null' then
    v_first := concat_ws(' · ',nullif(v_first,''),case when p_vi then 'Không thấy trong sheet' else '시트 내역 미확인' end);
    v_diffs := array_remove(v_diffs,'postings');
  elsif 'postings' = any(v_diffs) then
    v_first := concat_ws(' · ',nullif(v_first,''),case when (p_compared->'postings'->>'app')::integer > (p_compared->'postings'->>'sheet')::integer
      then case when p_vi then 'Nghi ghi sổ trùng' else '중복 기표 의심' end else case when p_vi then 'Ghi sổ thiếu một phần' else '일부 미반영' end end);
  end if;
  select string_agg(c_words->f->>i,case when p_vi then ', ' else '·' end order by n) into v_named
    from unnest(v_diffs) with ordinality x(f,n) where c_words ? f
      and not (f = 'amount' and ('postings' = any(v_diffs) or jsonb_typeof(v_a) = 'null' or jsonb_typeof(v_s) = 'null'));
  if v_named is not null then
    v_first := concat_ws(' · ',nullif(v_first,''),case when p_vi then 'Lệch ' || v_named else v_named || ' 불일치' end);
  end if;
  v_first := p_date || ' · ' || case when p_area = 'purchase' and p_party is not null then notification_private.work_text(p_party,'-') || ' · '
    else (c_areas->p_area->>i) || case when p_vi then ' · ' else ' ' end end || v_first;

  -- Line 2: the values of the most telling one.
  if 'amount' = any(v_diffs) then
    v_line := v_sheet || coalesce(v_sum,case when p_vi then 'chưa xác định' else '미확인' end) || ' / APP '
      || case when jsonb_typeof(v_a) = 'number' then notification_private.work_number((v_a#>>'{}')::numeric) || '₫'
        else case when p_vi then 'chưa xác định' else '미확인' end end;
    if jsonb_typeof(v_s) = 'number' and jsonb_typeof(v_a) = 'number' then
      v_gap := (v_s#>>'{}')::numeric - (v_a#>>'{}')::numeric;
      v_line := v_line || case when p_vi then ' · Lệch ' else ' · 차액 ' end || case when v_gap > 0 then '+' else '-' end
        || notification_private.work_number(abs(v_gap)) || '₫';
    end if;
  elsif 'paymentStatus' = any(v_diffs) then
    v_line := v_sheet || concat_ws(' ',c_words->(p_compared->'paymentStatus'->>'sheet')->>i,v_sum)
      || ' / APP ' || (c_words->(p_compared->'paymentStatus'->>'app')->>i);
  elsif 'account' = any(v_diffs) then
    select v_sheet || string_agg(a.names,' / APP ' order by a.side desc) || coalesce(' · ' || v_sum,'') into v_line from (
      select s.side,string_agg(case when p_vi then coalesce(c_accounts->>f.code,f.display_name) else f.display_name end,'→' order by c.n) names
        from unnest(array['app','sheet']) s(side)
        cross join lateral regexp_split_to_table(p_compared->'account'->>s.side,'>') with ordinality c(code,n)
        join public.ledger_fund_accounts f on f.code = c.code group by s.side) a;
  elsif 'businessDate' = any(v_diffs) then
    v_line := v_sheet || to_char((p_compared->'businessDate'->>'sheet')::date,case when p_vi then 'DD/MM' else 'MM/DD' end)
      || ' / APP ' || to_char((p_compared->'businessDate'->>'app')::date,case when p_vi then 'DD/MM' else 'MM/DD' end) || coalesce(' · ' || v_sum,'');
  elsif 'allocation' = any(v_diffs) then
    v_line := v_sheet || notification_private.work_number((p_compared->'allocation'->>'sheet')::numeric) || '₫ / APP '
      || notification_private.work_number((p_compared->'allocation'->>'app')::numeric) || '₫';
  elsif 'postings' = any(v_diffs) then
    v_line := v_sheet || (p_compared->'postings'->>'sheet') || case when p_vi then ' bút toán' else '건' end
      || ' / APP ' || (p_compared->'postings'->>'app') || case when p_vi then ' bút toán' else '건' end;
  else
    v_line := case when p_vi then 'Tự ghi sổ: ' else '자동 기표: ' end || case when p_compared->'posting'->>'app' = 'failed'
      then case when p_vi then 'thất bại' else '실패' end else case when p_vi then 'chưa rõ kết quả' else '결과 미확정' end end;
  end if;
  return v_first || E'\n' || v_line;
end $$;

-- An open notification of another source about the very same problem of the same purchase.
create function notification_private.ledger_sheet_review_covered(p_root bigint,p_compared jsonb) returns boolean
language sql stable set search_path = pg_catalog as $$
  select p_root is not null and case
    -- The purchase itself is not (rightly) in the ledger: internal source check, or failed booking.
    when d.diffs <@ array['amount','postings'] then exists (select 1 from notification_private.notifications n
      where n.type_code in ('ledger.inventory_purchase_review','ledger.inventory_projection_failed') and n.status = 'open'
        and n.subject_id = p_root::text and (n.type_code <> 'ledger.inventory_purchase_review' or n.dedupe_key like 'work:%'))
    -- The supplier payment notification waits for the payment of this very purchase.
    when d.diffs = array['paymentStatus'] and p_compared->'paymentStatus'->>'app' = 'unpaid' then exists (
      select 1 from notification_private.supplier_payment_items i
        join notification_private.work_subjects s on s.type_code = 'partner.supplier_payment_unconfirmed'
          and s.subject_id = i.party_id and s.generation = i.generation and s.active and s.state = 'created'
        join notification_private.notifications n on n.id = s.notification_id and n.status = 'open'
      where i.inventory_log_id = p_root)
    else false end
  from (select notification_private.ledger_sheet_review_diffs(p_compared) diffs) d
$$;

-- One run, all or nothing. Statuses: ok | duplicate (same run again: the stored result) | conflict (same
-- runId, other content) | incomplete | stale (finished over 24 hours ago) | invalid_input | invalid_items
-- (index + reason) | busy (retry the same run).
create function notification_private.ledger_sheet_review_publish(p_run jsonb) returns jsonb
language plpgsql set search_path = pg_catalog, public set lock_timeout = '2s' as $$
declare
  c_type constant text := 'ledger.inventory_purchase_review';
  v_run_id text; v_from date; v_to date; v_finished timestamptz; v_hash text; v_old record; v_areas text[]; v_complete boolean;
  v_step text; v_s jsonb; v_at timestamptz; v_ok text[] := '{}'; v_app_at timestamptz; v_post_at timestamptz;
  v_items jsonb := coalesce(p_run->'items','[]'::jsonb); v_accounts jsonb := coalesce(p_run->'accounts','[]'::jsonb);
  o jsonb; v_all jsonb := '[]'::jsonb; v_errors jsonb := '[]'::jsonb; v_index integer := 0; v_gap numeric; v_date date;
  c notification_private.ledger_sheet_review_cases; v_policy record; v_floor timestamptz; v_fact timestamptz; v_compared jsonb;
  v_focus record; v_href text; v_result jsonb; v_status text; v_results jsonb := '[]'::jsonb; v_message text; v_missing jsonb;
begin
  v_from := notification_private.ledger_sheet_review_date(p_run->'businessDateFrom');
  v_to := notification_private.ledger_sheet_review_date(p_run->'businessDateTo');
  v_finished := notification_private.ledger_sheet_review_time(p_run->'finishedAt');
  v_run_id := p_run->>'runId';
  if jsonb_typeof(p_run) is distinct from 'object' or exists (select 1 from jsonb_object_keys(p_run) k where k not in
      ('runId','businessDateFrom','businessDateTo','finishedAt','areas','steps','accounts','items'))
      or coalesce(v_run_id,'') !~ '^[A-Za-z0-9][A-Za-z0-9:_.-]{7,99}$'
      or v_from is null or v_to is null or v_finished is null or v_from > v_to or v_finished > now()
      or jsonb_typeof(p_run->'areas') is distinct from 'array' or jsonb_typeof(p_run->'steps') is distinct from 'object'
      or jsonb_typeof(v_items) <> 'array' or jsonb_typeof(v_accounts) <> 'array' then
    return jsonb_build_object('status','invalid_input');
  end if;
  if jsonb_array_length(v_items) > 100 or jsonb_array_length(v_accounts) > 20
      or exists (select 1 from jsonb_array_elements(p_run->'areas') a where jsonb_typeof(a) <> 'string' or a#>>'{}' not in
        ('purchase','expense','income','sales','card','payroll','transfer','recurring','account'))
      or exists (select 1 from jsonb_object_keys(p_run->'steps') k where k not in ('sheet','app','pos','postCheck')) then
    return jsonb_build_object('status','invalid_input');
  end if;
  select coalesce(array_agg(distinct a),'{}') into v_areas from jsonb_array_elements_text(p_run->'areas') a;
  if v_finished < notification_private.ledger_sheet_review_day_end(v_to) then
    return jsonb_build_object('status','incomplete','missing',jsonb_build_array('business_day'));
  end if;

  -- Steps: evidence, not a flag. A failed one is an observation of its own.
  foreach v_step in array array['sheet','app','pos','postCheck'] loop
    v_s := p_run->'steps'->v_step;
    continue when v_s is null or v_s = '{"status":"not_run"}'::jsonb;
    v_at := case when jsonb_typeof(v_s) = 'object' then notification_private.ledger_sheet_review_time(v_s->'checkedAt') end;
    if v_at is null or v_at > v_finished or v_at < v_finished - interval '24 hours' or v_at < notification_private.ledger_sheet_review_day_end(v_to)
        or exists (select 1 from jsonb_object_keys(v_s) k where k not in ('status','checkedAt','ref','count','reason','attempts'))
        or not coalesce(case v_s->>'status'
          when 'ok' then coalesce(v_s->>'ref','') ~ '^[A-Za-z0-9][A-Za-z0-9:_./-]{7,199}$' and (v_s->'count')::text ~ '^[0-9]{1,6}$'
            and (v_step <> 'sheet' or v_s->'count' <> '0'::jsonb) and not v_s ?| array['reason','attempts']
          when 'failed' then v_s->>'reason' in ('auth','timeout','http_error','unavailable','incomplete_data')
            and (v_s->'attempts')::text ~ '^([2-9]|[1-9][0-9])$'
          when 'not_finished' then v_step = 'sheet' and not v_s ?| array['reason','attempts']
          else false end,false) then
      return jsonb_build_object('status','invalid_input','reason','step_' || v_step);
    end if;
    if v_s->>'status' = 'ok' then v_ok := v_ok || v_step; end if;
    if v_step = 'app' then v_app_at := v_at; elsif v_step = 'postCheck' then v_post_at := v_at; end if;
    v_all := v_all || jsonb_build_array(jsonb_build_object('key','check:' || v_step,'kind','check','from',v_from,'to',v_to,
      'status',case when v_s->>'status' = 'ok' then 'matched' else 'mismatch' end,'factAt',v_at,
      'compared',jsonb_build_object('step',v_step,'reason',coalesce(v_s->>'reason',v_s->>'status'))));
  end loop;
  if 'postCheck' = any(v_ok) and 'app' = any(v_ok) and v_post_at < v_app_at then
    return jsonb_build_object('status','invalid_input','reason','step_postCheck');
  end if;
  select coalesce(jsonb_agg(s),'[]') into v_missing from unnest(array['sheet','app','postCheck']
    || case when v_areas && array['sales','card'] then array['pos'] else '{}'::text[] end) s where s <> all(v_ok);
  v_complete := v_missing = '[]'::jsonb;
  if not v_complete and (v_accounts <> '[]'::jsonb or exists (select 1 from jsonb_array_elements(v_items) i
      where i->>'status' is distinct from 'mismatch' or jsonb_typeof(i->'compared') is distinct from 'object'
        or (i->'compared') - 'posting' <> '{}'::jsonb)) then
    return jsonb_build_object('status','incomplete','missing',v_missing);
  end if;

  if not pg_try_advisory_xact_lock(hashtextextended('ledger_sheet_review',20261223)) then
    return jsonb_build_object('status','busy');
  end if;
  v_hash := md5(p_run::text);
  select payload_hash,result into v_old from notification_private.ledger_sheet_review_runs where run_id = v_run_id;
  if found then
    return case when v_old.payload_hash = v_hash then v_old.result || jsonb_build_object('status','duplicate')
      else jsonb_build_object('status','conflict') end;
  end if;
  if v_finished <= now() - interval '24 hours' then return jsonb_build_object('status','stale'); end if;

  -- Every item is valid before anything is written.
  for o in select value from jsonb_array_elements(v_items) loop
    begin
      o := notification_private.ledger_sheet_review_item(o,v_from,v_to,v_finished);
      if v_complete and o->>'area' <> all(v_areas) then raise exception using errcode = 'SR001', message = 'outside_scope'; end if;
      if exists (select 1 from jsonb_array_elements(v_all) x where x->>'key' = o->>'key') then
        raise exception using errcode = 'SR001', message = 'source_key_repeated';
      end if;
      v_all := v_all || jsonb_build_array(o);
    exception when sqlstate 'SR001' then
      get stacked diagnostics v_message = message_text;
      v_errors := v_errors || jsonb_build_array(jsonb_build_object('index',v_index,'reason',v_message));
    end;
    v_index := v_index + 1;
  end loop;
  if v_errors <> '[]'::jsonb then return jsonb_build_object('status','invalid_items','errors',v_errors); end if;
  -- Balances: only the part no listed transaction explains is a case, one per account.
  if v_complete and ('account' = any(v_areas)) <> (v_accounts <> '[]'::jsonb) then return jsonb_build_object('status','invalid_input','reason','accounts'); end if;
  for v_s in select value from jsonb_array_elements(v_accounts) loop
    v_date := notification_private.ledger_sheet_review_date(v_s->'balancedThrough');
    if jsonb_typeof(v_s) <> 'object' or exists (select 1 from jsonb_object_keys(v_s) k where k not in ('code','sheet','app','explained','balancedThrough'))
        or not exists (select 1 from public.ledger_fund_accounts f where f.code = v_s->>'code')
        or exists (select 1 from unnest(array['sheet','app','explained']) k where jsonb_typeof(v_s->k) is distinct from 'number'
          or abs((v_s->>k)::numeric) > 1000000000000)
        or (v_s ? 'balancedThrough' and (v_date is null or v_date >= v_to))
        or exists (select 1 from jsonb_array_elements(v_all) x where x->>'key' = 'account:' || (v_s->>'code')) then
      return jsonb_build_object('status','invalid_input','reason','accounts');
    end if;
    if v_s->'explained' <> '0'::jsonb and not exists (select 1 from jsonb_array_elements(v_all) x
        where x->>'kind' = 'transaction' and x->>'status' = 'mismatch') then
      return jsonb_build_object('status','invalid_input','reason','accounts_explained');
    end if;
    v_gap := (v_s->>'sheet')::numeric - (v_s->>'app')::numeric - (v_s->>'explained')::numeric;
    v_all := v_all || jsonb_build_array(jsonb_build_object('key','account:' || (v_s->>'code'),'kind','account','from',v_to,'to',v_to,
      'status',case when v_gap = 0 then 'matched' else 'mismatch' end,
      -- It appeared on the business day after the last balanced one.
      'factAt',case when v_date is not null then notification_private.ledger_sheet_review_day_end(v_date + 1) end,
      'compared',jsonb_build_object('account',v_s->>'code','sheet',v_s->'sheet','app',v_s->'app','residual',v_gap)));
  end loop;

  begin
    -- Shared until this run commits: the decision and the policy it used belong together.
    select enabled,revision,updated_at into v_policy from notification_private.policies where type_code = c_type for share;
    select sheet_review_from into v_floor from notification_private.work_runtime where id = 1;
    perform 1 from notification_private.push_scopes where code in ('ALL','LEDGER') order by code for share;

    for o in select value from jsonb_array_elements(v_all) loop
      select * into c from notification_private.ledger_sheet_review_cases where source_key = o->>'key' for update;
      -- A step or balance that is fine and was not a case: nothing to report.
      continue when o->>'kind' <> 'transaction' and o->>'status' = 'matched' and c.active is not true;
      if c.id is null and o->>'status' = 'matched' then
        v_status := 'unknown_case';
      elsif c.id is not null and v_finished <= c.last_finished_at
          -- An old failure or balance arriving after a complete run over the same period.
          or o->>'kind' <> 'transaction' and exists (select 1 from notification_private.ledger_sheet_review_runs r
            where r.complete and r.finished_at >= v_finished and r.business_date_from <= (o->>'from')::date and r.business_date_to >= (o->>'to')::date
              and case o->>'key' when 'check:pos' then r.areas && array['sales','card'] else o->>'kind' = 'check' or 'account' = any(r.areas) end) then
        v_status := 'stale'; -- a later run already decided this case
      elsif o->>'status' = 'matched' then
        if not c.active then
          v_status := 'already_matched';
        elsif c.kind = 'transaction' and (c.area <> o->>'area' or not coalesce((o->>'gone')::boolean,false)
              and exists (select 1 from jsonb_object_keys(c.compared) k where not o->'compared' ? k))
            or c.kind <> 'transaction' and (v_to < c.date_to or c.kind = 'check' and v_from > c.date_from) then
          -- Something compared before was not confirmed, or not the whole failed period: nothing changes.
          v_status := 'unproven';
        else
          v_status := 'resolved';
          if c.notification_id is not null then
            v_result := public.notification_resolve_v1(c.notification_id,c_type,
              notification_private.ledger_sheet_review_key(c.id,c.generation),'sheet_match_confirmed',
              jsonb_strip_nulls(jsonb_build_object('runId',v_run_id,'finishedAt',v_finished,'fingerprint',o->>'fingerprint')));
            if coalesce(v_result->>'status','') not in ('resolved','already_resolved') then
              raise exception using errcode = 'SR002', message = coalesce(v_result->>'status','unknown');
            end if;
          end if;
        end if;
        if v_status <> 'unproven' then
          update notification_private.ledger_sheet_review_cases set active = false,
            cleared_at = case when c.active then v_finished else cleared_at end,compared = o->'compared',
            fingerprint = o->>'fingerprint',last_run_id = v_run_id,last_finished_at = v_finished where id = c.id;
        end if;
      else
        -- A field not mentioned again keeps its last value: only a confirmed one can close.
        v_compared := case when c.active and c.kind = 'transaction' then c.compared || (o->'compared') else o->'compared' end;
        v_status := null; v_fact := null;
        if c.id is null or not c.active then
          if notification_private.ledger_sheet_review_covered((o->>'root')::bigint,v_compared) then
            v_status := 'covered'; -- the next run decides again
          else
            v_fact := case when o->>'kind' = 'transaction' then greatest(notification_private.ledger_sheet_review_day_end((o->>'to')::date),
                (o->>'attemptedAt')::timestamptz,
                -- A sheet change counts only when a complete run after the start had covered that day and area before it.
                case when o->>'changeKind' is distinct from 'sheet' or exists (select 1 from notification_private.ledger_sheet_review_runs r
                    where r.complete and o->>'area' = any(r.areas) and (o->>'to')::date between r.business_date_from and r.business_date_to
                      and r.finished_at < (o->>'changedAt')::timestamptz and r.finished_at >= greatest(v_policy.updated_at,v_floor))
                  then (o->>'changedAt')::timestamptz end)
              else (o->>'factAt')::timestamptz end;
            v_fact := greatest(v_fact,c.cleared_at);
            if not v_policy.enabled then v_status := 'disabled';
            elsif v_fact is null or (v_fact < greatest(v_policy.updated_at,v_floor) and o ? 'changedAt') then v_status := 'held';
            elsif v_fact < greatest(v_policy.updated_at,v_floor) then v_status := 'disabled'; end if;
          end if;
        elsif c.state = 'disabled' then
          v_status := 'disabled';
        end if;
        if v_status is null or v_status = 'disabled' then
          if c.id is null then
            insert into notification_private.ledger_sheet_review_cases(source_key,kind,area,date_from,date_to,root_log_id,fingerprint,compared,
                relation,last_run_id,last_finished_at)
              values (o->>'key',o->>'kind',o->>'area',(o->>'from')::date,(o->>'to')::date,(o->>'root')::bigint,o->>'fingerprint',v_compared,
                o->'relation',v_run_id,v_finished) returning * into c;
          else
            -- A failure lasting several runs keeps its whole period.
            update notification_private.ledger_sheet_review_cases set area = o->>'area',
              date_from = case when c.active and c.kind = 'check' then least(date_from,(o->>'from')::date) else (o->>'from')::date end,
              date_to = case when c.active and c.kind = 'check' then greatest(date_to,(o->>'to')::date) else (o->>'to')::date end,
              root_log_id = (o->>'root')::bigint,fingerprint = o->>'fingerprint',compared = v_compared,relation = o->'relation',
              last_run_id = v_run_id,last_finished_at = v_finished where id = c.id returning * into c;
          end if;
          if not c.active then
            -- Recorded before the upsert: the push enqueue trigger (same statement) checks this row.
            update notification_private.ledger_sheet_review_cases set generation = generation + 1,active = true,
              state = case when v_status = 'disabled' then 'disabled' else 'created' end,occurred_at = v_finished,
              policy_revision = case when v_status is null then v_policy.revision end,notification_id = null
              where id = c.id returning * into c;
          end if;
        end if;
        if v_status is null then
          -- The purchase or the entry itself when it is known (the ledger screen's own links), otherwise the month.
          v_href := '/admin/ledger/entries?month=' || to_char(c.date_to,'YYYY-MM');
          if c.root_log_id is not null then
            select w.focus_id,w.focus_date into v_focus from notification_private.inventory_projection_work(c.root_log_id) w;
            if v_focus.focus_id is not null and v_focus.focus_date is not null then
              v_href := '/admin/ledger/entries?month=' || to_char(v_focus.focus_date,'YYYY-MM') || '&inventoryLogId=' || v_focus.focus_id
                || '&sourceKey=inventory-log%3A' || v_focus.focus_id;
            end if;
          elsif o ? 'transactionId' then
            v_href := '/admin/ledger/entries?month=' || (o->>'transactionMonth') || '&transactionId=' || (o->>'transactionId');
          end if;
          v_result := public.notification_upsert_v2(c_type,notification_private.ledger_sheet_review_key(c.id,c.generation),
            jsonb_build_object('titleKo','장부 검토 필요','titleVi','Cần kiểm tra sổ sách',
              'bodyKo',notification_private.ledger_sheet_review_body(c.kind,c.area,c.date_to,o->>'party',c.compared,false),
              'bodyVi',notification_private.ledger_sheet_review_body(c.kind,c.area,c.date_to,o->>'party',c.compared,true),
              'subjectType','ledger_sheet_review','subjectId',c.id::text,'href',v_href),c.occurred_at);
          v_status := coalesce(v_result->>'status','unknown');
          if v_status not in ('created','observed') then raise exception using errcode = 'SR002', message = v_status; end if;
          update notification_private.ledger_sheet_review_cases set notification_id = (v_result->>'id')::bigint where id = c.id;
        end if;
      end if;
      v_results := v_results || jsonb_build_array(jsonb_build_object('key',o->>'key','status',v_status));
    end loop;
    v_result := jsonb_build_object('status','ok','runId',v_run_id,'complete',v_complete,'results',v_results);
    insert into notification_private.ledger_sheet_review_runs(run_id,business_date_from,business_date_to,areas,complete,finished_at,payload_hash,result)
      values (v_run_id,v_from,v_to,v_areas,v_complete,v_finished,v_hash,v_result);
  exception when sqlstate 'SR002' or lock_not_available then
    get stacked diagnostics v_message = message_text;
    return jsonb_build_object('status','busy','reason',v_message);
  end;
  return v_result;
end $$;

-- Push only while this very round is open, recent and decided under the policy revision still in force.
create function notification_private.ledger_sheet_review_push_current(p_key text,p_subject text,p_at timestamptz) returns boolean
language sql stable set search_path = pg_catalog as $$
  select coalesce(p_at > now() - interval '1 hour',false) and exists (
    select 1 from notification_private.ledger_sheet_review_cases c
    join notification_private.policies p on p.type_code = 'ledger.inventory_purchase_review' and p.revision = c.policy_revision
    where c.id = case when p_subject ~ '^[1-9][0-9]{0,15}$' then p_subject::bigint end
      and c.active and c.state = 'created' and c.occurred_at = p_at
      and p_key = notification_private.ledger_sheet_review_key(c.id,c.generation))
$$;

do $patch$
declare
  definition text;
  c_anchor constant text := 'if not notification_private.is_work_type(p_type) then return true; end if;';
begin
  definition := replace(pg_get_functiondef('notification_private.work_push_current(text,text,text,timestamptz)'::regprocedure),chr(13),'');
  if length(definition)-length(replace(definition,c_anchor,'')) <> length(c_anchor)
      or strpos(definition,'''ledger.inventory_purchase_pending''') = 0 then
    raise exception 'Unexpected notification baseline: work_push_current';
  end if;
  execute replace(definition,c_anchor,$new$if p_type = 'ledger.inventory_purchase_review' and p_key like 'sheet:%' then
    return notification_private.ledger_sheet_review_push_current(p_key,p_subject,p_at);
  end if;
  $new$ || c_anchor);
end
$patch$;

revoke all on notification_private.ledger_sheet_review_runs,notification_private.ledger_sheet_review_cases
  from public,anon,authenticated,service_role;
revoke all on function notification_private.ledger_sheet_review_key(bigint,integer),
  notification_private.ledger_sheet_review_day_end(date),
  notification_private.ledger_sheet_review_date(jsonb),
  notification_private.ledger_sheet_review_time(jsonb),
  notification_private.ledger_sheet_review_diffs(jsonb),
  notification_private.ledger_sheet_review_relation(text,bigint),
  notification_private.ledger_sheet_review_item(jsonb,date,date,timestamptz),
  notification_private.ledger_sheet_review_body(text,text,date,text,jsonb,boolean),
  notification_private.ledger_sheet_review_covered(bigint,jsonb),
  notification_private.ledger_sheet_review_publish(jsonb),
  notification_private.ledger_sheet_review_push_current(text,text,timestamptz)
from public,anon,authenticated,service_role;

commit;
