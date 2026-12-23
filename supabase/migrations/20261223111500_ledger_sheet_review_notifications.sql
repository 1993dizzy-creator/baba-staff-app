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
--   accounts  { code, sheet, app, explained, balancedThrough }: balances up to businessDateTo; explained = the part
--             caused by the transactions of this run (sheet - APP), which is derived again here
--   items     up to 100 transactions { sourceKey, fingerprint, area, businessDate, status, confirmedAt, relation,
--               compared, sheetAccount, attempt, change, removedRef }
--     sourceKey  stable identity of the transaction (existing sourceKey, file:tab:transaction, UUID,
--                ledger-transaction:<id>); a row or cell position is refused
--     businessDate  the day the case was first reported for; it stays the same for the life of the case
--     relation   { kind: inventory_log | ledger_transaction | payable | partner, id, also: [ids] }: the real APP
--                object, needed whenever an APP value is stated; also = further entries of the same sheet
--                transaction (partial or repeated bookings). One payment of several sheet lines: relate each line
--                to its payable
--     compared   { field: { sheet, app } }; the difference is derived here, never declared:
--                amount, paymentStatus (paid partial unpaid), account (fund code, 'a>b' for a transfer),
--                businessDate, allocation, postings (expected / found entries), posting ({ app: failed |
--                unknown | done }, automatic posting)
--                app: null = not found in the APP, sheet: null = not found in the sheet; never 0
--     sheetAccount  account of the sheet line; required when the transaction is not in the APP
--     attempt    { at, requestId and / or ref } of a failed / unknown automatic posting
--     change     { kind: 'sheet', changedAt, ref }: the sheet itself was edited; or, for an older business day,
--                { kind: 'ledger_transaction' | 'inventory_log', id }
--
-- Every stated APP value is read again from the ledger rows of the related object (ledger_sheet_review_facts:
-- an entry together with its corrections, its movements, payables, allocations, card matching). It uses the
-- given ids only; it never searches for a counterpart. A value that differs, cannot be told from those rows, or
-- a different day / account that is not mentioned makes the item 'held' (with the reason): nothing is recorded,
-- opened or closed for it, and it explains no balance.
-- An entry belongs to one case. A case keeps its area, business date and entries: an entry may only be left
-- when it is no longer in force, and only one booked later, carrying the sourceKey or for the same purchase
-- can take its place (of two alike entries neither); a changed sheet value needs the sheet change behind it.
--
-- Complete = sheet, app and postCheck (and pos for sales / card) are 'ok', after the business day ended.
-- An incomplete run may only report failed steps and failed / unknown automatic postings; with any other
-- item or a balance it is refused as a whole. It adds to an open case and never replaces what is known.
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
  party_name text,
  sheet_account text,
  -- Ledger entries (first entry of each correction chain) this case is about, and the payments / purchases
  -- they are allocated to.
  entries bigint[] not null default '{}',
  linked bigint[] not null default '{}',
  attempt jsonb,
  -- First and latest confirmation of the current round.
  opened_at timestamptz,
  confirmed_at timestamptz,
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

-- The first entry of a correction chain. Corrections, reversals and rebookings are rows of their own that
-- point to the entry they change.
create function notification_private.ledger_sheet_review_root(p_id bigint) returns bigint
language sql stable set search_path = pg_catalog, public as $$
  with recursive up as (
    select t.id,t.correction_of_id from public.ledger_transactions t where t.id = p_id
    union
    select t.id,t.correction_of_id from up join public.ledger_transactions t on t.id = up.correction_of_id
  )
  select id from up where correction_of_id is null
$$;

-- What the ledger itself says about the named objects, by id. Null = no such object. A value that these rows
-- do not state unambiguously is null.
--   entries    chains in force (not cancelled, not fully reversed); amount / effects are their net values
--   effects    { fund code: net change }, of the payments when the entry itself moved no money
--   basis      what effects are: 'direct' (the entry moved the money itself), 'payment' (a payment of payables),
--              'payable' (a debt: the confirmed payments allocated to it, amount is only the principal);
--              null = the money really paid cannot be told (no or mixed movements, non-cash allocation)
--   lastDate   latest business day of that money
--   linked     payments of the entries' payables, or the entries paid by a payment
create function notification_private.ledger_sheet_review_facts(p_kind text,p_ids bigint[]) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  v_ids bigint[] := p_ids; v_roots bigint[]; v_entries bigint[]; v_family bigint[]; v_payables bigint[]; v_paid bigint[]; v_linked bigint[];
  v_amount numeric; v_effects jsonb; v_codes text[]; v_dates date[]; v_account text; v_status text; v_allocation numeric; v_areas text[];
  v_type text; v_direct boolean; v_basis text;
begin
  if p_kind = 'inventory_log' then
    -- The booking of the purchase, as its ledger candidate records it.
    select array_agg(x.resolved_transaction_id) into v_ids from (select c.resolved_transaction_id from public.ledger_candidates c
      where c.source_type = 'inventory_purchase_log' and c.source_key = 'inventory-log:' || p_ids[1] and c.status = 'confirmed'
      order by c.id desc limit 1) x where x.resolved_transaction_id is not null;
  elsif p_kind = 'payable' then
    select array_agg(p.expense_transaction_id) into v_ids from public.ledger_payables p where p.id = p_ids[1];
    if v_ids is null then return null; end if;
  elsif p_kind <> 'ledger_transaction' then
    v_ids := null;
  elsif (select count(*) from public.ledger_transactions t where t.id = any(p_ids)) <> cardinality(p_ids) then
    return null;
  end if;
  select coalesce(array_agg(distinct notification_private.ledger_sheet_review_root(x)),'{}') into v_roots from unnest(v_ids) x;

  with recursive chain as (
    select t.id root,t.id,t.status,t.amount * t.economic_effect_sign net from public.ledger_transactions t where t.id = any(v_roots)
    union
    select c.root,t.id,t.status,t.amount * t.economic_effect_sign from chain c join public.ledger_transactions t on t.correction_of_id = c.id
  ), live as (
    select c.root,sum(c.net) net,array_agg(c.id) ids from chain c where c.status = 'confirmed' group by c.root having sum(c.net) <> 0
  )
  select coalesce((select array_agg(root order by root) from live),'{}'),(select sum(net) from live),
    coalesce((select array_agg(x) from live,unnest(live.ids) x),'{}') into v_entries,v_amount,v_family;

  -- Which work these entries are (purchases are recognized by ledger_sheet_review_relation).
  select array_agg(distinct a) into v_areas from (select t.*,c.name category from public.ledger_transactions t
      left join public.ledger_categories c on c.id = t.category_id where t.id = any(v_roots)) t
    cross join lateral unnest(case
      when t.type = 'payroll_payment' or t.source_type like 'payroll\_%' then array['payroll']
      when t.type = 'card_settlement_deposit' or t.source_type like 'card\_%' then array['card']
      when t.type = 'sales' then array['sales'] when t.type = 'income' then array['income']
      when t.type = 'balance_adjustment' then case when t.source_key like '%:pos-cash:%' then array['sales'] else array['transfer'] end
      when t.type in ('transfer','investment','owner_settlement','owner_settlement_payment') then array['transfer']
      when t.type = 'prepaid_expense_payment' or t.source_type = 'recurring_expense' then array['recurring']
      when t.type = 'expense' and exists (select 1 from public.ledger_recurring_expense_plans p where p.is_active and p.category_id = t.category_id)
        then array['expense','recurring']
      when t.type = 'expense' and t.category in ('급여/인건비','인건비','급여') then array['expense','payroll']
      when t.type in ('expense','expense_recognition','payable_payment') then array['expense'] else '{}'::text[] end) a
    where not exists (select 1 from public.ledger_transactions o where o.id = any(v_roots) and o.type <> t.type);
  select min(t.type) into v_type from public.ledger_transactions t where t.id = any(v_entries);

  select jsonb_object_agg(code,net) into v_effects from (select f.code,sum(m.amount) net from public.ledger_movements m
    join public.ledger_fund_accounts f on f.id = m.fund_account_id where m.transaction_id = any(v_family) group by f.code having sum(m.amount) <> 0) x;
  v_direct := v_effects is not null;
  v_basis := case when v_direct then case when v_type = 'payable_payment' then 'payment' else 'direct' end end;
  select array_agg(distinct t.business_date) into v_dates from public.ledger_transactions t where t.id = any(v_family);
  if v_type = 'payable_payment' then
    select sum(a.allocated_amount),array_agg(distinct notification_private.ledger_sheet_review_root(p.expense_transaction_id)),
        case when bool_and(p.status = 'paid') then 'paid' when bool_and(p.status in ('paid','partially_paid')) then 'partial' end
      into v_allocation,v_linked,v_status
      from public.ledger_payable_allocations a join public.ledger_payables p on p.id = a.payable_id where a.payment_transaction_id = any(v_family);
  elsif v_type = 'card_settlement_deposit' then
    select sum(c.matched_gross_amount) into v_allocation from public.ledger_card_reconciliations c
      where c.deposit_transaction_id = any(v_family) and c.status <> 'cancelled';
    v_status := 'paid';
  else
    select array_agg(p.id),case when bool_and(p.status = 'paid') then 'paid' when bool_and(p.status = 'unpaid') then 'unpaid' else 'partial' end
      into v_payables,v_status from public.ledger_payables p where p.expense_transaction_id = any(v_family) and p.status <> 'cancelled';
    if v_payables is null then
      v_status := case when v_direct then 'paid' end;
    else
      select sum(a.allocated_amount),array_agg(distinct notification_private.ledger_sheet_review_root(t.id)),array_agg(t.id)
        into v_allocation,v_linked,v_paid from public.ledger_payable_allocations a join public.ledger_transactions t on t.id = a.payment_transaction_id
        where a.payable_id = any(v_payables) and t.status = 'confirmed';
      v_allocation := coalesce(v_allocation,0);
      v_basis := null;
      if not v_direct then
        -- Paid later: account and day are those of the payments, as far as they agree.
        select jsonb_object_agg(code,net) into v_effects from (select f.code,-sum(a.allocated_amount) net from public.ledger_payable_allocations a
          join public.ledger_movements m on m.transaction_id = a.payment_transaction_id join public.ledger_fund_accounts f on f.id = m.fund_account_id
          where a.payable_id = any(v_payables) and a.payment_transaction_id = any(v_paid) group by f.code) x;
        select array_agg(distinct t.business_date) into v_dates from public.ledger_transactions t where t.id = any(v_paid);
        if coalesce((select sum(e.value::numeric) from jsonb_each_text(v_effects) e),0) = -v_allocation then v_basis := 'payable'; end if;
      end if;
    end if;
  end if;
  select array_agg(k order by v_effects->>k like '-%' desc) into v_codes from jsonb_object_keys(v_effects) k
    where k <> 'card_clearing' or v_type is distinct from 'card_settlement_deposit';
  v_account := case when v_type = 'transfer' then case when cardinality(v_codes) = 2 and v_effects->>v_codes[1] like '-%'
      and v_effects->>v_codes[2] not like '-%' then v_codes[1] || '>' || v_codes[2] end
    when cardinality(v_codes) = 1 then v_codes[1] end;
  return jsonb_build_object('entries',to_jsonb(v_entries),'linked',to_jsonb(coalesce(v_linked,'{}')),'areas',to_jsonb(coalesce(v_areas,'{}')),
    'amount',v_amount,'account',v_account,'businessDate',case when cardinality(v_dates) = 1 then v_dates[1] end,
    'paymentStatus',v_status,'allocation',v_allocation,'postings',cardinality(v_entries),'effects',coalesce(v_effects,'{}'),
    'basis',v_basis,'lastDate',(select max(x) from unnest(v_dates) x));
end $$;

-- The entry a posting request led to, if it did: payment request UUID or the sourceKey of a manual entry.
create function notification_private.ledger_sheet_review_request_entry(p_request text) returns bigint
language sql stable set search_path = pg_catalog, public as $$
  select min(x.id) from (
    select r.payment_transaction_id id from public.ledger_payable_payment_requests r
      where r.request_id = case when p_request ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then p_request::uuid end
    union all
    select t.id from public.ledger_transactions t where t.source_type = 'manual' and t.source_key = p_request
  ) x join public.ledger_transactions t on t.id = x.id and t.status = 'confirmed'
$$;

-- Validates one transaction and returns the observation. Raises SR001 (malformed: the run is refused) or
-- SR003 (not supported by the ledger rows: this item is held) with the reason.
create function notification_private.ledger_sheet_review_item(p_item jsonb,p_from date,p_to date,p_finished timestamptz) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  c_ref constant text := '^[A-Za-z0-9][A-Za-z0-9:_./-]{7,199}$';
  v_key text := p_item->>'sourceKey'; v_area text := p_item->>'area'; v_status text := p_item->>'status';
  v_date date; v_confirmed timestamptz; v_changed timestamptz; v_compared jsonb := '{}'::jsonb; v_attempt jsonb;
  v_field record; v_s jsonb; v_a jsonb; v_kind text; v_id bigint; v_ids bigint[]; v_root bigint; v_party text; v_purchase boolean := false;
  v_facts jsonb; v_diffs text[]; v_gone boolean; v_account text; v_amount numeric; v_effect jsonb; v_month text;
  v_booked boolean; v_paid numeric; v_known boolean := true;
begin
  if jsonb_typeof(p_item) is distinct from 'object' or exists (select 1 from jsonb_object_keys(p_item) k where k not in
      ('sourceKey','fingerprint','area','businessDate','status','confirmedAt','relation','compared','sheetAccount','attempt','change','removedRef')) then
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
  v_gone := coalesce(v_compared->'amount' = '{"sheet":null,"app":null}'::jsonb,false);
  v_account := v_compared->'account'->>'sheet';
  if p_item ? 'sheetAccount' then
    if coalesce(p_item->>'sheetAccount','') !~ (case when v_area = 'transfer' then '^[a-z_]+>[a-z_]+$' else '^[a-z_]+$' end)
        or exists (select 1 from regexp_split_to_table(p_item->>'sheetAccount','>') part
          where not exists (select 1 from public.ledger_fund_accounts f where f.code = part))
        or coalesce(v_account <> p_item->>'sheetAccount',false) then
      raise exception using errcode = 'SR001', message = 'sheet_account';
    end if;
    v_account := p_item->>'sheetAccount';
  elsif v_account is null and jsonb_typeof(v_compared->'amount'->'sheet') = 'number' and v_compared->'amount'->'app' = 'null'::jsonb then
    raise exception using errcode = 'SR001', message = 'sheet_account';
  end if;

  -- The real APP object.
  if p_item ? 'relation' then
    v_kind := p_item->'relation'->>'kind';
    if v_kind is null or v_kind not in ('inventory_log','ledger_transaction','payable','partner')
        or coalesce(p_item->'relation'->>'id','') !~ '^[1-9][0-9]{0,15}$'
        or exists (select 1 from jsonb_object_keys(p_item->'relation') k where k not in ('kind','id','also')) then
      raise exception using errcode = 'SR001', message = 'relation';
    end if;
    v_id := (p_item->'relation'->>'id')::bigint; v_ids := array[v_id];
    if p_item->'relation' ? 'also' then
      if v_kind <> 'ledger_transaction' or jsonb_typeof(p_item->'relation'->'also') <> 'array'
          or exists (select 1 from jsonb_array_elements(p_item->'relation'->'also') x where x::text !~ '^[1-9][0-9]{0,15}$') then
        raise exception using errcode = 'SR001', message = 'relation';
      end if;
      select v_ids || array_agg(x::bigint) into v_ids from jsonb_array_elements_text(p_item->'relation'->'also') x;
      if cardinality(v_ids) > 20 or cardinality(v_ids) <> (select count(distinct x) from unnest(v_ids) x) then
        raise exception using errcode = 'SR001', message = 'relation';
      end if;
    end if;
    select root_log_id,party_name into v_root,v_party from notification_private.ledger_sheet_review_relation(v_kind,
      case when v_kind = 'ledger_transaction' then notification_private.ledger_sheet_review_root(v_id) else v_id end);
    v_purchase := found;
    if v_kind in ('inventory_log','partner') and not v_purchase then raise exception using errcode = 'SR001', message = 'relation'; end if;
    v_facts := notification_private.ledger_sheet_review_facts(v_kind,case when v_kind = 'inventory_log' then array[v_root] else v_ids end);
    if v_facts is null then raise exception using errcode = 'SR001', message = 'relation'; end if;
    -- The object must be work of the stated area.
    if v_purchase <> (v_area = 'purchase') or (not v_purchase and not v_facts->'areas' ? v_area) then
      raise exception using errcode = 'SR001', message = 'relation_area';
    end if;
    if v_kind = 'ledger_transaction' then select to_char(t.business_date,'YYYY-MM') into v_month from public.ledger_transactions t where t.id = v_id; end if;
  end if;

  -- Stated APP values against the ledger rows of that object.
  for v_field in select key,value->'app' app from jsonb_each(v_compared) where key <> 'posting' loop
    if v_field.app = 'null'::jsonb then
      -- "Not in the APP": the named object, or an entry carrying this sourceKey, says otherwise.
      if jsonb_typeof(v_facts->'amount') = 'number' or notification_private.ledger_sheet_review_request_entry(v_key) is not null then
        raise exception using errcode = 'SR003', message = 'app_value_amount';
      end if;
    elsif v_facts is null or v_kind = 'partner' then
      raise exception using errcode = 'SR001', message = 'relation';
    elsif v_facts->v_field.key = 'null'::jsonb then
      raise exception using errcode = 'SR003', message = 'app_unverified_' || v_field.key;
    elsif v_facts->v_field.key <> v_field.app then
      raise exception using errcode = 'SR003', message = 'app_value_' || v_field.key;
    end if;
  end loop;
  -- A difference in day or account that the item does not mention: probably another entry.
  if jsonb_typeof(v_compared->'amount'->'app') = 'number' then
    if not v_compared ? 'businessDate' and v_facts->>'businessDate' <> v_date::text then
      raise exception using errcode = 'SR003', message = 'app_undeclared_businessDate';
    elsif not v_compared ? 'account' and v_facts->>'account' <> v_account then
      raise exception using errcode = 'SR003', message = 'app_undeclared_account';
    end if;
  end if;
  if v_compared->'posting'->>'app' = 'done' and coalesce(v_facts->'entries','[]') = '[]'::jsonb then
    raise exception using errcode = 'SR003', message = 'app_value_posting';
  end if;
  -- Only in the APP: an entry that really moved money, never an unpaid purchase.
  if v_compared->'amount'->'sheet' = 'null'::jsonb and not v_gone and v_facts->'effects' = '{}'::jsonb then
    raise exception using errcode = 'SR001', message = 'app_entry';
  end if;

  if v_status = 'matched' then
    if v_diffs <> '{}' or not v_compared ? 'amount'
        or not (v_compared ?& array['account','businessDate'] or v_gone) then
      raise exception using errcode = 'SR001', message = 'match_unproven';
    end if;
    if v_gone and coalesce(p_item->>'removedRef','') !~ c_ref then raise exception using errcode = 'SR001', message = 'removal_unproven'; end if;
  elsif v_diffs = '{}' then
    raise exception using errcode = 'SR001', message = 'no_difference';
  end if;
  if 'posting' = any(v_diffs) then
    -- Which request, or which recorded execution, failed or stayed unanswered.
    v_attempt := p_item->'attempt';
    if jsonb_typeof(v_attempt) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_attempt) k where k not in ('at','requestId','ref'))
        or coalesce(notification_private.ledger_sheet_review_time(v_attempt->'at') > v_confirmed,true) or not v_attempt ?| array['requestId','ref']
        or (v_attempt ? 'requestId' and coalesce(v_attempt->>'requestId','') !~ '^[A-Za-z0-9][A-Za-z0-9:_.-]{15,199}$')
        or (v_attempt ? 'ref' and coalesce(v_attempt->>'ref','') !~ c_ref) then
      raise exception using errcode = 'SR001', message = 'attempt';
    end if;
    -- The request did succeed, or the only thing reported is a failure of something that is booked.
    if notification_private.ledger_sheet_review_request_entry(v_attempt->>'requestId') is not null
        or (v_diffs = array['posting'] and (coalesce(v_facts->'entries','[]') <> '[]'::jsonb
          or notification_private.ledger_sheet_review_request_entry(v_key) is not null)) then
      raise exception using errcode = 'SR003', message = 'attempt_succeeded';
    end if;
  end if;
  if p_item ? 'change' then
    if p_item->'change'->>'kind' = 'sheet' and coalesce(p_item->'change'->>'ref','') ~ c_ref then
      v_changed := notification_private.ledger_sheet_review_time(p_item->'change'->'changedAt');
    elsif coalesce(p_item->'change'->>'id','') ~ '^[1-9][0-9]{0,15}$' then
      -- The time comes from the record itself: a related entry, or a later correction of it.
      if p_item->'change'->>'kind' = 'ledger_transaction' then
        select t.created_at into v_changed from public.ledger_transactions t where t.id = (p_item->'change'->>'id')::bigint
          and v_facts->'entries' @> to_jsonb(notification_private.ledger_sheet_review_root(t.id));
      elsif p_item->'change'->>'kind' = 'inventory_log' and v_purchase then
        select l.created_at into v_changed from public.inventory_logs l
          where l.id = (p_item->'change'->>'id')::bigint and v_root in (l.id,l.correction_of_inventory_log_id);
      end if;
    end if;
    if v_changed is null or v_changed > v_confirmed then raise exception using errcode = 'SR001', message = 'change'; end if;
  end if;

  -- What this difference does to each balance: money the sheet paid minus money the entries really moved, both
  -- up to the end of this run's period. No effect stated = not known: the balance is held.
  v_booked := coalesce(v_facts->'entries','[]') <> '[]'::jsonb;
  if v_compared ? 'amount' and not v_gone
      and (not v_booked or (v_facts->>'basis' is not null and coalesce((v_facts->>'lastDate')::date <= p_to,true))) then
    v_amount := (v_compared->'amount'->>'sheet')::numeric;
    if v_booked and v_facts->>'basis' <> 'payment' and v_amount is not null then
      -- The amount of a debt is its principal. Paid is what the sheet allocates, or all of it when it says so.
      v_paid := case when v_facts->>'basis' = 'payable' and v_compared ? 'allocation' then (v_compared->'allocation'->>'sheet')::numeric
        when v_facts->>'basis' = 'direct' and not v_compared ? 'paymentStatus' or v_compared->'paymentStatus'->>'sheet' = 'paid' then v_amount end;
      if v_paid > v_amount or v_compared->'paymentStatus'->>'sheet' <>
          (case when v_paid = v_amount then 'paid' when v_paid > 0 then 'partial' else 'unpaid' end) then
        v_paid := null;
      end if;
      v_known := v_paid is not null; v_amount := v_paid;
    elsif v_amount is null and v_facts->>'basis' = 'payable' and v_compared ? 'allocation' then
      v_known := false; -- not in the sheet, yet paid there
    end if;
    if not v_known then
      v_effect := null;
    elsif v_amount is null then
      v_effect := '{}';
    elsif v_account like '%>%' and v_area = 'transfer' then
      v_effect := jsonb_build_object(split_part(v_account,'>',1),-v_amount,split_part(v_account,'>',2),v_amount);
    elsif v_account is not null and v_account not like '%>%' then
      v_effect := case when v_area = 'card' and v_account <> 'card_clearing' then jsonb_build_object(v_account,v_amount,'card_clearing',-v_amount)
        when v_area in ('income','sales','card') then jsonb_build_object(v_account,v_amount)
        when v_area <> 'transfer' then jsonb_build_object(v_account,-v_amount) end;
    end if;
    if v_effect is not null then
      select coalesce(jsonb_object_agg(k,d),'{}') into v_effect from (select k,coalesce((v_effect->>k)::numeric,0) - coalesce((v_facts->'effects'->>k)::numeric,0) d
        from (select jsonb_object_keys(v_effect) k union select jsonb_object_keys(coalesce(v_facts->'effects','{}'))) x) y
        where d <> 0
        -- An entry that moved the account the other way (refund, adjustment): the sheet side is not known for sure.
        having not exists (select 1 from jsonb_each_text(v_effect) e where e.value::numeric * (v_facts->'effects'->>e.key)::numeric < 0);
    end if;
  end if;
  return jsonb_strip_nulls(jsonb_build_object('key',v_key,'kind','transaction','status',v_status,'area',v_area,'from',v_date,'to',v_date,
      'fingerprint',p_item->>'fingerprint','confirmedAt',v_confirmed,'root',v_root,'party',v_party,'relation',p_item->'relation',
      'transactionId',case when v_kind = 'ledger_transaction' then v_id end,'transactionMonth',v_month,
      'sheetAccount',v_account,'attempt',v_attempt,'changedAt',v_changed,'changeKind',p_item->'change'->>'kind','gone',nullif(v_gone,false),'effect',v_effect,
      'entries',coalesce(v_facts->'entries','[]'),'linked',coalesce(v_facts->'linked','[]')))
    || jsonb_build_object('compared',v_compared);
end $$;

-- Is this still the transaction the case is about? Null = yes, otherwise the reason.
create function notification_private.ledger_sheet_review_identity(c notification_private.ledger_sheet_review_cases,o jsonb) returns text
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  v_new bigint[] := array(select x::bigint from jsonb_array_elements_text(o->'entries') x);
  v_linked bigint[] := array(select x::bigint from jsonb_array_elements_text(o->'linked') x);
begin
  -- One entry answers for one sheet transaction only.
  if exists (select 1 from notification_private.ledger_sheet_review_cases x where x.kind = 'transaction' and x.source_key <> o->>'key'
      and x.entries && (v_new || v_linked)) then
    return 'entry_in_use';
  end if;
  if c.id is null then return null; end if;
  if c.area <> o->>'area' then return 'area_changed'; end if;
  if c.date_from <> (o->>'from')::date then return 'business_date_changed'; end if;
  if c.root_log_id <> (o->>'root')::bigint then return 'purchase_changed'; end if;
  -- An entry is left only when it was cancelled or fully reversed.
  if exists (select 1 from unnest(c.entries) x where x <> all(v_new)
      and notification_private.ledger_sheet_review_facts('ledger_transaction',array[x])->'entries' <> '[]'::jsonb) then
    return 'entry_in_force';
  end if;
  if coalesce((o->>'gone')::boolean,false) then
    -- Nor may the purchase itself, or the requested posting, be booked.
    return case when notification_private.ledger_sheet_review_request_entry(c.attempt->>'requestId') is not null
      or (c.root_log_id is not null and notification_private.ledger_sheet_review_facts('inventory_log',array[c.root_log_id])->'entries' <> '[]'::jsonb)
      then 'entry_in_force' end;
  end if;
  -- A new entry: booked after the case was opened, under this sourceKey, or for the same purchase.
  if exists (select 1 from public.ledger_transactions t where t.id = any(v_new) and t.id <> all(c.entries)
      and not (t.created_at > c.opened_at or coalesce(t.source_type = 'manual' and t.source_key = c.source_key,false)
        or coalesce(c.root_log_id = (o->>'root')::bigint,false))) then
    return 'entry_unlinked';
  end if;
  -- Linked by its time and values only: not when the ledger holds another free entry just like it.
  if exists (select 1 from public.ledger_transactions t join public.ledger_transactions x on x.type = t.type and x.business_date = t.business_date
        and x.amount = t.amount and x.status = 'confirmed' and x.correction_of_id is null and x.id <> t.id
      where t.id = any(v_new) and t.id <> all(c.entries)
        and not (coalesce(t.source_type = 'manual' and t.source_key = c.source_key,false) or coalesce(c.root_log_id = (o->>'root')::bigint,false)
          or coalesce(t.id = notification_private.ledger_sheet_review_root(notification_private.ledger_sheet_review_request_entry(c.attempt->>'requestId')),false))
        and x.id <> all(v_new) and not exists (select 1 from notification_private.ledger_sheet_review_cases y where x.id = any(y.entries))
        and (select array_agg((m.fund_account_id,m.amount) order by m.fund_account_id) from public.ledger_movements m where m.transaction_id = x.id)
          is not distinct from (select array_agg((m.fund_account_id,m.amount) order by m.fund_account_id) from public.ledger_movements m where m.transaction_id = t.id)) then
    return 'entry_ambiguous';
  end if;
  if c.active and o->'compared'->'posting'->>'app' = 'done'
      and notification_private.ledger_sheet_review_root(notification_private.ledger_sheet_review_request_entry(c.attempt->>'requestId')) <> all(v_new) then
    return 'entry_unlinked';
  end if;
  -- The sheet side moved: only with the sheet change made since it was last confirmed.
  if (o->>'changeKind' = 'sheet' and (o->>'changedAt')::timestamptz > c.confirmed_at) is not true and (
      exists (select 1 from jsonb_each(o->'compared') f where c.compared ? f.key and c.compared->f.key->'sheet' is distinct from f.value->'sheet')
      or c.sheet_account <> o->>'sheetAccount'
      or (not c.compared ? 'businessDate' and o->'compared'->'businessDate'->>'sheet' <> c.date_from::text)) then
    return 'sheet_change_unproven';
  end if;
  return null;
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

-- An open notification of another source with the same proven cause. Sharing the purchase is not enough:
-- the sheet must agree with the purchase record, so that the ledger entry is the one thing that is wrong.
create function notification_private.ledger_sheet_review_covered(p_root bigint,p_compared jsonb) returns boolean
language sql stable set search_path = pg_catalog, public as $$
  select coalesce(case
    when p_root is null then false
    -- Internal source check (booked with another amount), or a booking that failed (not booked).
    when d.diffs = array['amount'] then exists (
      select 1 from public.inventory_logs l cross join lateral notification_private.inventory_projection_work(l.id) w
        join notification_private.notifications n on n.status = 'open' and n.subject_id = l.id::text
          and case when p_compared->'amount'->'app' = 'null'::jsonb
            then w.state = 'failed' and n.type_code = 'ledger.inventory_projection_failed'
            else w.state = 'review' and n.type_code = 'ledger.inventory_purchase_review' and n.dedupe_key like 'work:%' end
      where l.id = p_root and l.change_quantity > 0
        and not exists (select 1 from public.inventory_logs f where f.correction_of_inventory_log_id = l.id)
        and inventory_ledger_private.purchase_billed_amount_v1(l.id,null)->>'mode' = 'auto'
        and round(l.change_quantity * l.new_purchase_price,3) = (p_compared->'amount'->>'sheet')::numeric)
    -- The supplier payment notification waits for the payment of this very purchase, of the same amount.
    when d.diffs = array['paymentStatus'] and p_compared ? 'amount' and p_compared->'paymentStatus'->>'app' = 'unpaid' then exists (
      select 1 from notification_private.supplier_payment_items i
        join notification_private.work_subjects s on s.type_code = 'partner.supplier_payment_unconfirmed'
          and s.subject_id = i.party_id and s.generation = i.generation and s.active and s.state = 'created'
        join notification_private.notifications n on n.id = s.notification_id and n.status = 'open'
      where i.inventory_log_id = p_root)
    else false end,false)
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
  v_focus record; v_href text; v_result jsonb; v_status text; v_results jsonb := '[]'::jsonb; v_message text; v_missing jsonb; v_reason text; v_unknown boolean := false; v_balance numeric;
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
      -- A difference whose effect on the balances is not known, that is held (here or below), or that uses an
      -- entry of another item of this run explains nothing.
      if o->>'status' = 'mismatch' and v_accounts <> '[]'::jsonb and not v_unknown then
        select * into c from notification_private.ledger_sheet_review_cases where source_key = o->>'key';
        v_unknown := not o ? 'effect' or notification_private.ledger_sheet_review_identity(c,o) is not null
          or exists (select 1 from jsonb_array_elements(v_all) x cross join jsonb_array_elements(x->'entries') e
            where (o->'entries') || (o->'linked') @> e.value)
          or exists (select 1 from jsonb_array_elements(v_all) x cross join jsonb_array_elements(x->'linked') e where o->'entries' @> e.value);
      end if;
      v_all := v_all || jsonb_build_array(o);
    exception when sqlstate 'SR003' then
      get stacked diagnostics v_message = message_text;
      v_unknown := true;
      select v_all || jsonb_build_array(jsonb_build_object('key',i->>'sourceKey','kind','transaction','status','held','reason',v_message))
        into v_all from (select v_items->v_index i) x;
    when sqlstate 'SR001' then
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
    -- The APP balance as the ledger has it (one sum per listed account), and the explained part as the listed
    -- transactions really account for it: same account, same sign, same total. Otherwise no conclusion.
    select coalesce(sum(m.amount),0) into v_balance from public.ledger_movements m join public.ledger_transactions t on t.id = m.transaction_id
      where m.fund_account_id = (select f.id from public.ledger_fund_accounts f where f.code = v_s->>'code') and t.status = 'confirmed' and t.business_date <= v_to;
    select coalesce(sum((x->'effect'->>(v_s->>'code'))::numeric),0) into v_gap from jsonb_array_elements(v_all) x where x->>'status' = 'mismatch';
    v_reason := case when v_balance <> (v_s->>'app')::numeric then 'app_balance' when v_unknown then 'effect_unknown'
      when v_gap <> (v_s->>'explained')::numeric then 'explained' end;
    v_gap := (v_s->>'sheet')::numeric - v_balance - v_gap;
    v_all := v_all || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('key','account:' || (v_s->>'code'),'kind','account','from',v_to,'to',v_to,
      'status',case when v_reason is not null then 'held' when v_gap = 0 then 'matched' else 'mismatch' end,'reason',v_reason,
      -- It appeared on the business day after the last balanced one.
      'factAt',case when v_date is not null then notification_private.ledger_sheet_review_day_end(v_date + 1) end,
      'compared',jsonb_build_object('account',v_s->>'code','sheet',v_s->'sheet','app',v_s->'app','residual',v_gap))));
  end loop;

  begin
    -- Shared until this run commits: the decision and the policy it used belong together.
    select enabled,revision,updated_at into v_policy from notification_private.policies where type_code = c_type for share;
    select sheet_review_from into v_floor from notification_private.work_runtime where id = 1;
    perform 1 from notification_private.push_scopes where code in ('ALL','LEDGER') order by code for share;

    for o in select value from jsonb_array_elements(v_all) loop
      if o->>'status' = 'held' then
        v_results := v_results || jsonb_build_array(jsonb_build_object('key',o->>'key','status','held','reason',o->>'reason'));
        continue;
      end if;
      select * into c from notification_private.ledger_sheet_review_cases where source_key = o->>'key' for update;
      v_reason := null;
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
      elsif o->>'kind' = 'transaction' and (v_complete or c.active is not true)
          and notification_private.ledger_sheet_review_identity(c,o) is not null then
        -- Another transaction, or a change nobody proved: the case stays as it is.
        v_status := case when o->>'status' = 'matched' then 'unproven' else 'held' end;
        v_reason := notification_private.ledger_sheet_review_identity(c,o);
      elsif o->>'status' = 'matched' then
        if not c.active then
          v_status := 'already_matched';
        elsif c.kind = 'transaction' and not coalesce((o->>'gone')::boolean,false)
              and exists (select 1 from jsonb_object_keys(c.compared) k where not o->'compared' ? k)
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
            fingerprint = o->>'fingerprint',confirmed_at = (o->>'confirmedAt')::timestamptz,sheet_account = coalesce(o->>'sheetAccount',sheet_account),
            entries = array(select x::bigint from jsonb_array_elements_text(o->'entries') x),
            linked = array(select x::bigint from jsonb_array_elements_text(o->'linked') x),
            last_run_id = v_run_id,last_finished_at = v_finished where id = c.id;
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
                (o->'attempt'->>'at')::timestamptz,
                -- A sheet change counts only when a complete run after the start had covered that day and area before it.
                case when o->>'changeKind' is distinct from 'sheet' or exists (select 1 from notification_private.ledger_sheet_review_runs r
                    where r.complete and o->>'area' = any(r.areas) and (o->>'to')::date between r.business_date_from and r.business_date_to
                      and r.finished_at < (o->>'changedAt')::timestamptz and r.finished_at >= greatest(v_policy.updated_at,v_floor))
                  then (o->>'changedAt')::timestamptz end)
              else (o->>'factAt')::timestamptz end;
            v_fact := greatest(v_fact,c.cleared_at);
            if not v_policy.enabled then v_status := 'disabled';
            elsif v_fact is null or (v_fact < greatest(v_policy.updated_at,v_floor) and o ? 'changedAt') then v_status := 'held'; v_reason := 'occurrence_unproven';
            elsif v_fact < greatest(v_policy.updated_at,v_floor) then v_status := 'disabled'; end if;
          end if;
        elsif c.state = 'disabled' then
          v_status := 'disabled';
        end if;
        if v_status is null or v_status = 'disabled' then
          if c.id is null then
            insert into notification_private.ledger_sheet_review_cases(source_key,kind,area,date_from,date_to,root_log_id,fingerprint,compared,
                relation,party_name,sheet_account,entries,linked,attempt,confirmed_at,last_run_id,last_finished_at)
              values (o->>'key',o->>'kind',o->>'area',(o->>'from')::date,(o->>'to')::date,(o->>'root')::bigint,o->>'fingerprint',v_compared,
                o->'relation',o->>'party',o->>'sheetAccount',array(select x::bigint from jsonb_array_elements_text(o->'entries') x),
                array(select x::bigint from jsonb_array_elements_text(o->'linked') x),o->'attempt',(o->>'confirmedAt')::timestamptz,
                v_run_id,v_finished) returning * into c;
          elsif c.active and c.kind = 'transaction' and not v_complete then
            -- Only the posting is new: everything a complete run established stays.
            update notification_private.ledger_sheet_review_cases set compared = v_compared,attempt = coalesce(o->'attempt',attempt),
              last_run_id = v_run_id,last_finished_at = v_finished where id = c.id returning * into c;
          else
            -- A failure lasting several runs keeps its whole period.
            update notification_private.ledger_sheet_review_cases set area = o->>'area',
              date_from = case when c.active and c.kind = 'check' then least(date_from,(o->>'from')::date) else (o->>'from')::date end,
              date_to = case when c.active and c.kind = 'check' then greatest(date_to,(o->>'to')::date) else (o->>'to')::date end,
              root_log_id = coalesce((o->>'root')::bigint,case when c.active then root_log_id end),
              party_name = coalesce(o->>'party',case when c.active then party_name end),
              relation = coalesce(o->'relation',case when c.active then relation end),
              sheet_account = coalesce(o->>'sheetAccount',case when c.active then sheet_account end),
              attempt = coalesce(o->'attempt',case when c.active then attempt end),
              entries = array(select x::bigint from jsonb_array_elements_text(o->'entries') x),
              linked = array(select x::bigint from jsonb_array_elements_text(o->'linked') x),
              fingerprint = o->>'fingerprint',compared = v_compared,confirmed_at = (o->>'confirmedAt')::timestamptz,
              last_run_id = v_run_id,last_finished_at = v_finished where id = c.id returning * into c;
          end if;
          if not c.active then
            -- Recorded before the upsert: the push enqueue trigger (same statement) checks this row.
            update notification_private.ledger_sheet_review_cases set generation = generation + 1,active = true,opened_at = confirmed_at,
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
              'bodyKo',notification_private.ledger_sheet_review_body(c.kind,c.area,c.date_to,c.party_name,c.compared,false),
              'bodyVi',notification_private.ledger_sheet_review_body(c.kind,c.area,c.date_to,c.party_name,c.compared,true),
              'subjectType','ledger_sheet_review','subjectId',c.id::text,'href',v_href),c.occurred_at);
          v_status := coalesce(v_result->>'status','unknown');
          if v_status not in ('created','observed') then raise exception using errcode = 'SR002', message = v_status; end if;
          update notification_private.ledger_sheet_review_cases set notification_id = (v_result->>'id')::bigint where id = c.id;
        end if;
      end if;
      v_results := v_results || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('key',o->>'key','status',v_status,'reason',v_reason)));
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
  notification_private.ledger_sheet_review_root(bigint),
  notification_private.ledger_sheet_review_facts(text,bigint[]),
  notification_private.ledger_sheet_review_request_entry(text),
  notification_private.ledger_sheet_review_item(jsonb,date,date,timestamptz),
  notification_private.ledger_sheet_review_identity(notification_private.ledger_sheet_review_cases,jsonb),
  notification_private.ledger_sheet_review_body(text,text,date,text,jsonb,boolean),
  notification_private.ledger_sheet_review_covered(bigint,jsonb),
  notification_private.ledger_sheet_review_publish(jsonb),
  notification_private.ledger_sheet_review_push_current(text,text,timestamptz)
from public,anon,authenticated,service_role;

commit;
