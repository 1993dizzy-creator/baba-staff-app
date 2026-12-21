-- BABA-NOTIFICATION-09-EXPANSION: seven existing work banners -> the common notification system.
--
-- Each type reuses the existing business decision (no new rule):
--   attendance.early_leave_review       public.attendance_early_leave_context_v1 (earlyLeaveReviewRequired)
--   attendance.missing_checkout         check-in without check-out, effective store close + 30 min
--                                       (same store close lookup as the early-leave context and
--                                       lib/attendance/policy-engine getAdminMissingCheckoutReviewAt)
--   ledger.inventory_purchase_pending   notification_private.inventory_projection_work = 'pending'
--   ledger.inventory_purchase_review    notification_private.inventory_projection_work = 'review'
--                                       (the 'failed' state stays with ledger.inventory_projection_failed)
--   inventory.low_stock                 the inventory page rule: active, low_stock_enabled, threshold set,
--                                       quantity <= threshold
--   sales.pos_unpaid_long               CUKCUK payment_status = 1, not cancelled, pending >= 30 min
--                                       (lib/sales/pos-pending-payment-policy); one notification per receipt
--   partner.supplier_payment_unconfirmed  confirmed inventory purchase booked as payment verification
--                                       pending with an outstanding amount (APP only, never pushed)
-- Payroll extra work and payroll review are NOT registered: their decision exists only in the payroll
-- calculation (TypeScript), without a DB rule or a persisted fact time.
--
-- Shared structure
-- * work_subjects: per (type, subject) the current occurrence generation, its fact time and its one-time
--   decision ('created' under a policy revision, or 'disabled' = recorded, never sent).
-- * work_marks: append-only business transitions written by small AFTER triggers (inventory low stock,
--   attendance, early-leave decisions) with their edge ('open' / 'clear' / 'change') and time. Inserting
--   never conflicts with another row, so a trigger never waits on a sweep. Marks are deleted only by the
--   decision that consumed them, in the same subtransaction (a failed decision keeps them).
-- * work_checks: when a subject (purchase roots: one row for both purchase types) was last evaluated and
--   whether that evaluation decided (failures = 0) or not (retry / unknown: failures counts them). Sweeps
--   skip decided subjects whose sources did not change, and find undecided ones again after a growing
--   delay (1, 2, 4 ... 60 minutes; at most 8 times without a source change), never in a tight loop.
-- * work_gates: one lease per write-path type group across server instances, owned by a random token
--   (later rounds and the release must present it, so a late release of an expired lease never ends a
--   newer one); a write arriving while its group runs elsewhere asks that run for one more pass.
-- Creation and resolution run in notification_work_sync_v1, called by bounded sweeps on existing cron and
-- successful write paths. Within one sweep interval, open -> clear -> open is seen from the marks: the
-- current occurrence is resolved at the clear and a new one starts at the following open.
-- Fact times are business times only (check-out, store close + 30 min, POS status change, inventory log /
-- correction creation, payable creation, the mark of a low-stock transition); never a discovery time and
-- never a metadata update. Work whose fact time is missing or not after the previous resolution is recorded
-- as disabled (never sent). Work that existed before this migration is never sent: every fact time before
-- the install is disabled, so no install-time scan or baseline is needed.
-- No business row, amount, status or posting is changed. Registered OFF, in-app ON / push OFF.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '120s';

insert into notification_private.types(code,domain,access_roles,default_severity) values
  ('attendance.early_leave_review','attendance',array['owner','master'],'warning'),
  ('attendance.missing_checkout','attendance',array['owner','master'],'warning'),
  ('ledger.inventory_purchase_pending','ledger',array['owner','master'],'normal'),
  ('ledger.inventory_purchase_review','ledger',array['owner','master'],'warning'),
  ('inventory.low_stock','inventory',array['owner','master','manager','leader'],'warning'),
  ('sales.pos_unpaid_long','sales',array['owner','master','manager'],'warning'),
  ('partner.supplier_payment_unconfirmed','partner',array['owner','master'],'normal');
insert into notification_private.policies(type_code,enabled,in_app_enabled,push_enabled,rules) values
  ('attendance.early_leave_review',false,true,false,'{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb),
  ('attendance.missing_checkout',false,true,false,'{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb),
  ('ledger.inventory_purchase_pending',false,true,false,'{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb),
  ('ledger.inventory_purchase_review',false,true,false,'{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb),
  -- Leaders only for their own part: enforced per event by pos_inventory_event_allowed (below).
  ('inventory.low_stock',false,true,false,'{"groups":[{"roles":["owner","master","manager","leader"],"parts":[]}],"userIds":[]}'::jsonb),
  ('sales.pos_unpaid_long',false,true,false,'{"groups":[{"roles":["owner","master","manager"],"parts":[]}],"userIds":[]}'::jsonb),
  ('partner.supplier_payment_unconfirmed',false,true,false,'{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb);
-- The APP-only type gets no push area (no delivery can be queued, claimed or sent for it) and, like the
-- supplier registration type, its push channel can never be stored as ON.
alter table notification_private.policies add constraint supplier_payment_work_no_push
  check (type_code <> 'partner.supplier_payment_unconfirmed' or not push_enabled);
insert into notification_private.type_push_areas(type_code,area_code,requires_occurred_at) values
  ('attendance.early_leave_review','ATT',true),
  ('attendance.missing_checkout','ATT',true),
  ('ledger.inventory_purchase_pending','LEDGER',true),
  ('ledger.inventory_purchase_review','LEDGER',true),
  ('inventory.low_stock','INV',true),
  ('sales.pos_unpaid_long','SALES',true);

create function notification_private.is_work_type(p_type text) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select coalesce(p_type in ('attendance.early_leave_review','attendance.missing_checkout',
    'ledger.inventory_purchase_pending','ledger.inventory_purchase_review','inventory.low_stock',
    'sales.pos_unpaid_long','partner.supplier_payment_unconfirmed'),false)
$$;

create function notification_private.work_key(p_subject bigint,p_generation integer) returns text
language sql immutable set search_path = pg_catalog as $$
  select 'work:' || p_subject || ':' || p_generation
$$;

create table notification_private.work_subjects (
  type_code text not null references notification_private.types(code),
  subject_id bigint not null check (subject_id > 0),
  generation integer not null check (generation >= 1),
  active boolean not null,
  -- Fact time of the current generation (never the discovery time).
  occurred_at timestamptz not null,
  state text not null check (state in ('disabled','created')),
  policy_revision integer,
  notification_id bigint references notification_private.notifications(id),
  -- When the last generation ended: the clear transition when one was recorded, otherwise the sweep
  -- that saw it cleared (a later fact time must be after it to count as a new occurrence).
  cleared_at timestamptz,
  recorded_at timestamptz not null default now(),
  primary key (type_code,subject_id),
  constraint work_subjects_created_check check (state <> 'created' or policy_revision is not null)
);
create index work_subjects_active_idx on notification_private.work_subjects(type_code,subject_id) where active;

create table notification_private.work_marks (
  id bigint generated always as identity primary key,
  type_code text not null references notification_private.types(code),
  subject_id bigint not null check (subject_id > 0),
  edge text not null check (edge in ('open','clear','change')),
  marked_at timestamptz not null default clock_timestamp()
);
create index work_marks_subject_idx on notification_private.work_marks(type_code,subject_id,id);

create table notification_private.work_checks (
  type_code text not null references notification_private.types(code),
  subject_id bigint not null check (subject_id > 0),
  checked_at timestamptz not null,
  failures smallint not null default 0 check (failures >= 0),
  primary key (type_code,subject_id)
);
create index work_checks_checked_idx on notification_private.work_checks(checked_at);

-- One global gate for untyped write-path sweeps (crons force it); the install time bounds every fact time.
create table notification_private.work_runtime (
  id integer primary key check (id = 1),
  sweep_started_at timestamptz not null,
  installed_at timestamptz not null
);
insert into notification_private.work_runtime values (1,'-infinity',now());

create table notification_private.work_gates (
  group_key text primary key,
  started_at timestamptz not null,
  again boolean not null default false,
  owner uuid
);

alter table notification_private.work_subjects enable row level security;
alter table notification_private.work_marks enable row level security;
alter table notification_private.work_checks enable row level security;
alter table notification_private.work_runtime enable row level security;
alter table notification_private.work_gates enable row level security;
revoke all on notification_private.work_subjects,notification_private.work_marks,notification_private.work_checks,
  notification_private.work_runtime,notification_private.work_gates from public,anon,authenticated,service_role;

-- Missing check-out scan only reads the few open attendance rows.
create index if not exists attendance_records_open_checkin_idx on public.attendance_records(work_date)
  where check_in_at is not null and check_out_at is null;

-- Both purchase types of a root share one check row (they are decided together).
create function notification_private.work_check_key(p_type text) returns text
language sql immutable set search_path = pg_catalog as $$
  select case when p_type like 'ledger.inventory_purchase_%' then 'ledger.inventory_purchase_pending' else p_type end
$$;

-- An undecided subject (retry / unknown) is due again after 1, 2, 4 ... minutes (at most 60), and only
-- for its first 8 failures; after that only a new transition or a source change brings it back.
create function notification_private.work_retry_due(p_failures smallint,p_checked_at timestamptz) returns boolean
language sql stable set search_path = pg_catalog as $$
  select p_failures between 1 and 8
    and p_checked_at <= now() - least(power(2,p_failures - 1),60) * interval '1 minute'
$$;

create function notification_private.work_check_set(p_type text,p_subject bigint,p_decided boolean) returns void
language sql security definer set search_path = pg_catalog, public as $$
  insert into notification_private.work_checks as c(type_code,subject_id,checked_at,failures)
  values (notification_private.work_check_key(p_type),p_subject,now(),case when p_decided then 0 else 1 end)
  on conflict (type_code,subject_id) do update set checked_at = excluded.checked_at,
    failures = case when p_decided then 0 else least(c.failures + 1,32767) end
$$;

create function notification_private.work_business_date(p_at timestamptz) returns date
language sql stable set search_path = pg_catalog as $$
  select ((p_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date
$$;

-- Effective store close of a business date: the same lookup as attendance_early_leave_context_v1
-- (active setting version, weekday hours, active actual-close override; 01:00 without a setting).
-- NULL = closed day without an override (no missing check-out decision).
create function notification_private.work_store_close_at(p_date date) returns timestamptz
language plpgsql stable set search_path = pg_catalog, public as $$
declare v_setting bigint; v_cutoff time; v_close time; v_override time;
begin
  select id,business_day_cutoff_time into v_setting,v_cutoff from public.store_setting_versions
    where state = 'active' and effective_from_business_date <= p_date
    order by effective_from_business_date desc, id desc limit 1;
  if v_setting is not null then
    select case when is_closed then null else close_time end into v_close
      from public.store_business_hours where setting_version_id = v_setting
        and weekday = extract(dow from p_date)::integer;
  else
    v_close := '01:00';
  end if;
  v_cutoff := coalesce(v_cutoff,'03:00');
  select actual_close_time into v_override from public.store_business_day_overrides
    where business_date = p_date and state = 'active';
  v_close := coalesce(v_override,v_close);
  if v_close is null then return null; end if;
  return (p_date + case when v_close < v_cutoff then 1 else 0 end + v_close) at time zone 'Asia/Ho_Chi_Minh';
end $$;

create function notification_private.work_text(p_value text,p_fallback text) returns text
language sql immutable set search_path = pg_catalog as $$
  select left(coalesce(regexp_replace(nullif(btrim(p_value),''),'[[:cntrl:]]',' ','g'),p_fallback),60)
$$;

create function notification_private.work_number(p_value numeric) returns text
language sql immutable set search_path = pg_catalog as $$
  select case when p_value is null then '-' when p_value = trunc(p_value)
    then to_char(p_value,'FM999,999,999,999,990') else trim_scale(round(p_value,3))::text end
$$;

-- Current business state of one subject. state: 'open' | 'clear' | 'unknown' (not decidable now: never
-- creates nor resolves). occurred_at: the business fact time when the source has one (low stock: none,
-- the transition mark is used). Values shown in the card (stock, outstanding amount) are those at the
-- occurrence and are labelled so; the work screen shows the current value.
create function notification_private.work_eval(p_type text,p_subject bigint)
returns table(state text,occurred_at timestamptz,payload jsonb)
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  ar public.attendance_records;
  ctx jsonb;
  w record;
  lg record;
  inv record;
  rc record;
  pay record;
  v_name text;
  v_at timestamptz;
  v_due timestamptz;
  v_remaining numeric;
  v_href text;
begin
  state := 'unknown'; occurred_at := null; payload := null;
  if p_subject is null or p_subject < 1 or not notification_private.is_work_type(p_type) then return next; return; end if;

  if p_type in ('attendance.early_leave_review','attendance.missing_checkout') then
    select * into ar from public.attendance_records where id = p_subject;
    if ar.id is null then state := 'clear'; return next; return; end if;
    select notification_private.work_text(coalesce(nullif(btrim(u.name),''),nullif(btrim(u.full_name),''),u.username),'#' || ar.user_id)
      into v_name from public.users u where u.id = ar.user_id;
    v_name := coalesce(v_name,'#' || ar.user_id);
    v_href := '/admin/payroll/attendance/' || ar.user_id || '?month=' || to_char(ar.work_date,'YYYY-MM') || '&date=' || ar.work_date;
    if p_type = 'attendance.early_leave_review' then
      ctx := public.attendance_early_leave_context_v1(ar);
      if ctx is null or jsonb_typeof(ctx->'earlyLeaveReviewRequired') is distinct from 'boolean' then return next; return; end if;
      if not (ctx->>'earlyLeaveReviewRequired')::boolean then state := 'clear'; return next; return; end if;
      -- Became review work at the check-out, or when a decision for it was revoked later.
      select max(o.revoked_at) into v_at from public.attendance_record_manual_overrides o
        where o.attendance_record_id = ar.id and o.override_metric = 'early_leave' and o.revoked_at is not null;
      state := 'open';
      occurred_at := greatest(ar.check_out_at,v_at);
      payload := jsonb_build_object('titleKo','조퇴 검토','titleVi','Xem xét về sớm',
        'bodyKo',v_name || ' · ' || ar.work_date || ' · ' || (ctx->>'effectiveEarlyLeaveMinutes') || '분'
          || E'\n조퇴 기록을 검토해 주세요.',
        'bodyVi',v_name || ' · ' || ar.work_date || ' · ' || (ctx->>'effectiveEarlyLeaveMinutes') || ' phút'
          || E'\nVui lòng xem xét lượt về sớm.',
        'subjectType','attendance_record','subjectId',ar.id::text,'href',v_href);
      return next; return;
    end if;
    if ar.check_in_at is null or ar.check_out_at is not null
      or coalesce(ar.status,'') in ('leave','unauthorized_absence') then
      state := 'clear'; return next; return;
    end if;
    v_due := notification_private.work_store_close_at(ar.work_date) + interval '30 minutes';
    if v_due is null then return next; return; end if;
    if v_due > now() then state := 'clear'; return next; return; end if;
    state := 'open';
    occurred_at := v_due;
    payload := jsonb_build_object('titleKo','미퇴근','titleVi','Chưa chấm công ra',
      'bodyKo',v_name || ' · ' || ar.work_date || E'\n퇴근 기록을 확인해 주세요.',
      'bodyVi',v_name || ' · ' || ar.work_date || E'\nVui lòng kiểm tra giờ ra.',
      'subjectType','attendance_record','subjectId',ar.id::text,'href',v_href);
    return next; return;
  end if;

  if p_type in ('ledger.inventory_purchase_pending','ledger.inventory_purchase_review') then
    select * into w from notification_private.inventory_projection_work(p_subject);
    if w.state is null or w.state = 'unknown' then return next; return; end if;
    if (p_type = 'ledger.inventory_purchase_pending' and w.state <> 'pending')
      or (p_type = 'ledger.inventory_purchase_review' and w.state <> 'review') then
      state := 'clear'; return next; return;
    end if;
    select l.id,l.created_at,l.item_name,l.item_name_vi,l.business_date into lg from public.inventory_logs l where l.id = p_subject;
    -- The purchase or its latest correction was saved (business events only). Candidate and projection
    -- timestamps move on re-projection or retries and are never a fact time.
    occurred_at := greatest(lg.created_at,
      (select max(f.created_at) from public.inventory_logs f where f.correction_of_inventory_log_id = p_subject));
    if occurred_at is null then return next; return; end if;
    state := 'open';
    v_href := '/admin/ledger/entries?month=' || to_char(w.focus_date,'YYYY-MM') || '&inventoryLogId=' || w.focus_id
      || '&sourceKey=inventory-log%3A' || w.focus_id
      || case when p_type = 'ledger.inventory_purchase_review' then '&inventoryProjection=1' else '' end;
    payload := jsonb_build_object(
      'titleKo',case when p_type = 'ledger.inventory_purchase_pending' then '입고 확정대기' else '입고 검토 필요' end,
      'titleVi',case when p_type = 'ledger.inventory_purchase_pending' then 'Phiếu nhập chờ xác nhận' else 'Phiếu nhập cần kiểm tra' end,
      'bodyKo',notification_private.work_text(lg.item_name,'#' || p_subject) || ' · ' || coalesce(lg.business_date::text,'-')
        || case when p_type = 'ledger.inventory_purchase_pending' then E'\n장부내역에서 입고를 확정해 주세요.'
          else E'\n장부내역에서 입고 내용을 검토해 주세요.' end,
      'bodyVi',notification_private.work_text(coalesce(nullif(btrim(lg.item_name_vi),''),lg.item_name),'#' || p_subject)
        || ' · ' || coalesce(lg.business_date::text,'-')
        || case when p_type = 'ledger.inventory_purchase_pending' then E'\nVui lòng xác nhận phiếu nhập trong sổ.'
          else E'\nVui lòng kiểm tra nội dung phiếu nhập trong sổ.' end,
      'subjectType','inventory_purchase','subjectId',p_subject::text,'href',v_href);
    return next; return;
  end if;

  if p_type = 'inventory.low_stock' then
    select i.id,i.item_name,i.item_name_vi,i.quantity,i.unit,i.low_stock_threshold,i.low_stock_enabled,i.is_active
      into inv from public.inventory i where i.id = p_subject;
    if inv.id is null or not (coalesce(inv.is_active,true) and inv.low_stock_enabled is true
      and inv.low_stock_threshold is not null and coalesce(inv.quantity,0) <= inv.low_stock_threshold) then
      state := 'clear'; return next; return;
    end if;
    state := 'open';
    payload := jsonb_build_object('titleKo','재고 부족','titleVi','Tồn kho thấp',
      'bodyKo',notification_private.work_text(inv.item_name,'#' || inv.id) || E'\n알림 시 '
        || notification_private.work_number(coalesce(inv.quantity,0)) || ' ' || coalesce(inv.unit,'')
        || ' · 기준 ' || notification_private.work_number(inv.low_stock_threshold) || ' ' || coalesce(inv.unit,''),
      'bodyVi',notification_private.work_text(coalesce(nullif(btrim(inv.item_name_vi),''),inv.item_name),'#' || inv.id)
        || E'\nLúc thông báo ' || notification_private.work_number(coalesce(inv.quantity,0)) || ' ' || coalesce(inv.unit,'')
        || ' · Mức tối thiểu ' || notification_private.work_number(inv.low_stock_threshold) || ' ' || coalesce(inv.unit,''),
      'subjectType','inventory_item','subjectId',inv.id::text,'href','/inventory?itemId=' || inv.id);
    return next; return;
  end if;

  if p_type = 'sales.pos_unpaid_long' then
    select r.id,r.source,r.payment_status,r.is_canceled,r.status_changed_at,r.ref_date,r.business_date,r.ref_no,r.final_amount
      into rc from public.pos_sales_receipts r where r.id = p_subject;
    if rc.id is null or rc.source is distinct from 'cukcuk' or rc.payment_status is distinct from 1 or rc.is_canceled is true then
      state := 'clear'; return next; return;
    end if;
    -- status_changed_at is not maintained for older rows: the POS invoice time is the earliest start.
    v_at := coalesce(rc.status_changed_at,rc.ref_date);
    if v_at is null or rc.business_date is null then return next; return; end if;
    if v_at + interval '30 minutes' > now() then state := 'clear'; return next; return; end if;
    -- One notification per receipt. The business-day close notification is a different event (one per
    -- day, its own policy and recipients) and never hides this one.
    state := 'open';
    occurred_at := v_at + interval '30 minutes';
    payload := jsonb_build_object('titleKo','POS 장기 미결제','titleVi','POS chưa thanh toán lâu',
      'bodyKo','영업일 ' || rc.business_date || ' · 영수증 ' || notification_private.work_text(rc.ref_no,'#' || rc.id)
        || ' · ' || notification_private.work_number(rc.final_amount)
        || E'\n30분 이상 결제되지 않은 영수증을 확인해 주세요.',
      'bodyVi','Ngày kinh doanh ' || rc.business_date || ' · Hóa đơn ' || notification_private.work_text(rc.ref_no,'#' || rc.id)
        || ' · ' || notification_private.work_number(rc.final_amount)
        || E'\nVui lòng kiểm tra hóa đơn chưa thanh toán quá 30 phút.',
      'subjectType','pos_receipt','subjectId',rc.id::text,
      'href','/admin/sales/receipts?businessDate=' || rc.business_date || '&receiptId=' || rc.id);
    return next; return;
  end if;

  -- partner.supplier_payment_unconfirmed
  select p.id,p.status,p.original_amount,p.created_at,e.status e_status,e.source_type,e.source_snapshot,e.business_date,
      lp.name party_name
    into pay from public.ledger_payables p
    join public.ledger_transactions e on e.id = p.expense_transaction_id
    left join public.ledger_parties lp on lp.id = p.party_id
    where p.id = p_subject;
  if pay.id is null or pay.status = 'cancelled' or pay.e_status is distinct from 'confirmed'
    or pay.source_snapshot->>'paymentVerification' is distinct from 'pending'
    or pay.source_type not in ('inventory_purchase_candidate','inventory_purchase_log','inventory_purchase_rebook') then
    state := 'clear'; return next; return;
  end if;
  v_remaining := pay.original_amount - coalesce((select sum(a.allocated_amount) from public.ledger_payable_allocations a
    join public.ledger_transactions pt on pt.id = a.payment_transaction_id and pt.status = 'confirmed'
    where a.payable_id = pay.id),0);
  if v_remaining is null then return next; return; end if;
  if v_remaining <= 0 then state := 'clear'; return next; return; end if;
  state := 'open';
  occurred_at := pay.created_at;
  payload := jsonb_build_object('titleKo','결제 미확인','titleVi','Chưa xác nhận thanh toán',
    'bodyKo',notification_private.work_text(pay.party_name,'-') || ' · ' || coalesce(pay.business_date::text,'-')
      || ' · 알림 시 잔액 ' || notification_private.work_number(v_remaining) || E'\n미납금 현황의 기타에서 결제를 확인해 주세요.',
    'bodyVi',notification_private.work_text(pay.party_name,'-') || ' · ' || coalesce(pay.business_date::text,'-')
      || ' · Còn nợ lúc thông báo ' || notification_private.work_number(v_remaining) || E'\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.',
    'subjectType','ledger_payable','subjectId',pay.id::text,
    'href','/admin/ledger/payables?month=' || coalesce(to_char(pay.business_date,'YYYY-MM'),to_char(now(),'YYYY-MM')));
  return next;
end $$;

-- Ends the current generation of a locked subject. A resolution that is not confirmed raises BW901: the
-- caller's subtransaction (subject update, mark deletion) is undone and retried later.
create function notification_private.work_close(p_type text,p_subject bigint,p_cleared_at timestamptz) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare s notification_private.work_subjects; v_result jsonb;
begin
  update notification_private.work_subjects set active = false, cleared_at = p_cleared_at
    where type_code = p_type and subject_id = p_subject and active returning * into s;
  if s.notification_id is null then return jsonb_build_object('status','cleared'); end if;
  v_result := public.notification_resolve_v1(s.notification_id,p_type,notification_private.work_key(p_subject,s.generation),
    'work_no_longer_pending',null);
  if coalesce(v_result->>'status','') not in ('resolved','already_resolved') then
    raise exception using errcode = 'BW901', message = 'resolve:' || coalesce(v_result->>'status','unknown');
  end if;
  return v_result;
end $$;

-- One (type, subject) decision. The caller holds the subject's advisory lock.
create function notification_private.work_sync_one(p_type text,p_subject bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s notification_private.work_subjects;
  w record;
  v_ids bigint[];
  v_clear_id bigint;
  v_clear_at timestamptz;
  v_open_at timestamptz;
  v_installed timestamptz;
  v_at timestamptz;
  v_policy record;
  v_area text;
  v_generation integer;
  v_key text;
  v_previous jsonb;
  v_result jsonb;
  v_reason text;
begin
  select * into s from notification_private.work_subjects
    where type_code = p_type and subject_id = p_subject for update nowait;
  -- Transitions recorded since the last decision, in their recorded order (id). Only these ids are
  -- consumed (later inserts stay).
  select array_agg(m.id order by m.id), max(m.id) filter (where m.edge = 'clear')
    into v_ids, v_clear_id
    from notification_private.work_marks m where m.type_code = p_type and m.subject_id = p_subject;
  select m.marked_at into v_clear_at from notification_private.work_marks m where m.id = v_clear_id;
  select max(m.marked_at) into v_open_at from notification_private.work_marks m
    where m.id = any(coalesce(v_ids,'{}')) and m.edge = 'open' and m.id > coalesce(v_clear_id,0);
  select * into w from notification_private.work_eval(p_type,p_subject);

  if w.state = 'unknown' then
    -- Nothing is decided; the transitions stay for the retry (a day at most: they never block newer ones).
    delete from notification_private.work_marks where id = any(coalesce(v_ids,'{}')) and marked_at < now() - interval '1 day';
    return jsonb_build_object('status','unknown','type',p_type);
  end if;

  begin
    -- The current occurrence ended between two sweeps (a clear transition after its fact time).
    if coalesce(s.active,false) and v_clear_at is not null and v_clear_at >= s.occurred_at then
      v_previous := notification_private.work_close(p_type,p_subject,v_clear_at);
      s.active := false; s.cleared_at := v_clear_at;
    end if;

    if w.state = 'clear' then
      if coalesce(s.active,false) then
        v_result := notification_private.work_close(p_type,p_subject,now());
      else
        v_result := coalesce(v_previous,jsonb_build_object('status','obsolete'));
        v_previous := null;
      end if;
    elsif coalesce(s.active,false) then
      v_result := case when s.state = 'created' then jsonb_build_object('status','observed','id',s.notification_id)
        else jsonb_build_object('status','disabled') end;
    else
      -- A new occurrence: its business fact time (the latest open transition when one was recorded).
      v_generation := coalesce(s.generation,0) + 1;
      v_at := greatest(v_open_at,w.occurred_at);
      select installed_at into v_installed from notification_private.work_runtime where id = 1;
      v_reason := case
        when v_at is null then 'no_fact_time'
        -- An open transition recorded after the clear orders it; otherwise the fact must be later.
        when s.cleared_at is not null and v_open_at is null and v_at <= s.cleared_at then 'fact_time_not_after_resolution'
        when v_at < v_installed then 'before_install' end;
      v_at := least(coalesce(v_at,now()),now());
      if v_reason is null then
        -- Eligible only if the type was already ON, with no later policy change, when the work occurred.
        -- The policy row is shared until this decision commits.
        select enabled,revision,updated_at into v_policy from notification_private.policies
          where type_code = p_type for share nowait;
        if not coalesce(v_policy.enabled and v_policy.updated_at <= v_at,false) then v_reason := 'policy'; end if;
      end if;
      if v_reason is not null then
        insert into notification_private.work_subjects as x(type_code,subject_id,generation,active,occurred_at,state)
        values (p_type,p_subject,v_generation,true,v_at,'disabled')
        on conflict (type_code,subject_id) do update set generation = excluded.generation, active = true,
          occurred_at = excluded.occurred_at, state = 'disabled', policy_revision = null, notification_id = null,
          recorded_at = now();
        v_result := jsonb_build_object('status','disabled','reason',v_reason);
      else
        select area_code into v_area from notification_private.type_push_areas where type_code = p_type;
        if v_area is not null then
          perform 1 from notification_private.push_scopes where code in ('ALL',v_area) order by code for share nowait;
        end if;
        -- Recorded before the upsert: the push enqueue trigger (same statement) checks this row.
        insert into notification_private.work_subjects as x(type_code,subject_id,generation,active,occurred_at,state,policy_revision)
        values (p_type,p_subject,v_generation,true,v_at,'created',v_policy.revision)
        on conflict (type_code,subject_id) do update set generation = excluded.generation, active = true,
          occurred_at = excluded.occurred_at, state = 'created', policy_revision = excluded.policy_revision,
          notification_id = null, recorded_at = now();
        v_key := notification_private.work_key(p_subject,v_generation);
        v_result := public.notification_upsert_v2(p_type,v_key,w.payload,v_at);
        if v_result->>'status' in ('created','observed') then
          update notification_private.work_subjects set notification_id = (v_result->>'id')::bigint
            where type_code = p_type and subject_id = p_subject;
        elsif v_result->>'status' = 'disabled' then
          update notification_private.work_subjects set state = 'disabled', policy_revision = null
            where type_code = p_type and subject_id = p_subject;
        else
          -- Not a decision: undo this generation (and keep the marks); the next sweep retries.
          raise exception using errcode = 'BW901', message = coalesce(v_result->>'status','unknown');
        end if;
      end if;
    end if;
    -- The decision is complete: only now are its transitions consumed.
    delete from notification_private.work_marks where id = any(coalesce(v_ids,'{}'));
  exception when sqlstate 'BW901' or lock_not_available then
    return jsonb_build_object('status','retry','type',p_type,'reason',sqlerrm);
  end;
  return v_result || jsonb_build_object('type',p_type)
    || case when v_previous is not null then jsonb_build_object('previous',v_previous) else '{}'::jsonb end;
end $$;

-- Creates, keeps or resolves the notification(s) of one subject from its current business state.
-- A purchase root is decided for both purchase types together (pending -> review is a resolution of
-- one and an occurrence of the other). Never waits on a business row.
create function public.notification_work_sync_v1(p_type text,p_subject bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '400ms' as $$
declare v_group text; v_results jsonb := '[]'::jsonb; v_type text; v_result jsonb; v_decided boolean := true;
begin
  if not notification_private.is_work_type(p_type) or p_subject is null or p_subject < 1 then
    return jsonb_build_object('status','invalid_input');
  end if;
  v_group := case when p_type like 'ledger.inventory_purchase_%' then 'ledger.inventory_purchase' else p_type end;
  if not pg_try_advisory_xact_lock(hashtextextended('notification_work:' || v_group || ':' || p_subject,20261221)) then
    return jsonb_build_object('status','busy');
  end if;
  for v_type in select unnest(case when v_group = 'ledger.inventory_purchase'
      then array['ledger.inventory_purchase_pending','ledger.inventory_purchase_review'] else array[p_type] end) loop
    v_result := notification_private.work_sync_one(v_type,p_subject);
    v_results := v_results || jsonb_build_array(v_result);
    v_decided := v_decided and v_result->>'status' not in ('retry','unknown');
  end loop;
  -- One check per subject (purchase root: both types). Undecided if any type was not decided.
  perform notification_private.work_check_set(p_type,p_subject,v_decided);
  return jsonb_build_object('status','ok','results',v_results);
exception when lock_not_available then
  return jsonb_build_object('status','busy');
end $$;

-- Bounded discovery for the sweeps, at most p_limit items in all. Sources are interleaved (rank within
-- each source first), so neither the marks, the new-work scans nor the re-check of current work can
-- starve the others:
--   1 marks         recorded business transitions, oldest first
--   2 missing       due missing check-outs of the last 3 business days (enabled type)
--   3 unpaid        CUKCUK receipts pending >= 30 min, business date >= yesterday (enabled type)
--   4 purchases     the existing ledger banner source set (enabled types), only roots changed since their
--                   last decided check
--   5 payables      outstanding verification-pending payables (enabled type), only changed since checked
--   6 current work  active occurrences, least recently checked first (not within 2 minutes)
-- In every source an undecided subject (retry / unknown) comes back only when work_retry_due (or after a
-- newer transition / source change); a decided one follows the source's own rule.
-- p_types limits the sources to those types (write paths). Not forced, it takes the lease of that type
-- group (30 seconds, released by notification_work_release_v1): while another instance holds it the call
-- answers throttled and asks that run for one more pass; the answer of a taken lease carries its owner
-- token. The later rounds of that run pass the token (p_lease): accepted only while that same lease is
-- still current. Untyped calls share a 15-second gate unless p_force (crons).
create function public.notification_work_candidates_v1(p_limit integer,p_force boolean default false,p_types text[] default null,
  p_lease uuid default null)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit,20),1),50);
  v_today date := notification_private.work_business_date(now());
  v_types text[];
  v_key text;
  v_owner uuid;
  v_items jsonb;
begin
  if p_types is not null and (cardinality(p_types) = 0 or cardinality(p_types) > 7
      or exists (select 1 from unnest(p_types) t where not notification_private.is_work_type(t))) then
    return jsonb_build_object('status','invalid_input');
  end if;
  v_types := coalesce(p_types,array['attendance.early_leave_review','attendance.missing_checkout',
    'ledger.inventory_purchase_pending','ledger.inventory_purchase_review','inventory.low_stock',
    'sales.pos_unpaid_long','partner.supplier_payment_unconfirmed']);
  if p_types is null and not coalesce(p_force,false) then
    update notification_private.work_runtime set sweep_started_at = now()
      where id = 1 and sweep_started_at <= now() - interval '15 seconds';
    if not found then return jsonb_build_object('status','throttled','items','[]'::jsonb); end if;
  elsif p_types is not null and not coalesce(p_force,false) then
    v_key := (select string_agg(distinct t,',' order by t) from unnest(p_types) t);
    if p_lease is not null then
      -- A later round of the run that holds this lease: only while that very lease is current.
      perform 1 from notification_private.work_gates
        where group_key = v_key and owner = p_lease and started_at > now() - interval '30 seconds';
      if not found then return jsonb_build_object('status','lease_lost','items','[]'::jsonb); end if;
      v_owner := p_lease;
    else
      insert into notification_private.work_gates as g(group_key,started_at,again,owner)
      values (v_key,now(),false,gen_random_uuid())
      on conflict (group_key) do update set started_at = now(), again = false, owner = excluded.owner
        where g.started_at <= now() - interval '30 seconds'
      returning owner into v_owner;
      if v_owner is null then
        update notification_private.work_gates set again = true where group_key = v_key;
        return jsonb_build_object('status','throttled','items','[]'::jsonb);
      end if;
    end if;
  end if;
  -- Old checks of subjects that are no longer work (bounded).
  delete from notification_private.work_checks c where (c.type_code,c.subject_id) in (
    select k.type_code,k.subject_id from notification_private.work_checks k
    where k.checked_at < now() - interval '14 days' and not exists (select 1 from notification_private.work_subjects s
      where s.type_code in (k.type_code,'ledger.inventory_purchase_review') and s.subject_id = k.subject_id and s.active)
    order by k.checked_at limit 200);

  with enabled as (
    select type_code from notification_private.policies where enabled and type_code = any(v_types)
  ), marks as (
    select m.type_code,m.subject_id,row_number() over (order by min(m.id)) rn,1 src
    from (select x.id,x.type_code,x.subject_id from notification_private.work_marks x
      where x.type_code = any(v_types)
        -- An undecided subject waits for its retry time, unless a newer transition was recorded.
        and not exists (select 1 from notification_private.work_checks c
          where c.type_code = notification_private.work_check_key(x.type_code) and c.subject_id = x.subject_id
            and c.failures > 0 and c.checked_at >= x.marked_at and not notification_private.work_retry_due(c.failures,c.checked_at))
      order by x.id limit v_limit * 4) m
    group by m.type_code,m.subject_id order by min(m.id) limit v_limit
  ), missing as (
    select 'attendance.missing_checkout'::text type_code,r.id subject_id,row_number() over (order by r.id) rn,2 src
    from public.attendance_records r
    where exists (select 1 from enabled e where e.type_code = 'attendance.missing_checkout')
      and r.check_in_at is not null and r.check_out_at is null and r.work_date between v_today - 2 and v_today
      and coalesce(r.status,'') not in ('leave','unauthorized_absence')
      and not exists (select 1 from notification_private.work_subjects s
        where s.type_code = 'attendance.missing_checkout' and s.subject_id = r.id and s.active)
      and not exists (select 1 from notification_private.work_checks c where c.type_code = 'attendance.missing_checkout'
        and c.subject_id = r.id and case when c.failures = 0 then c.checked_at > now() - interval '10 minutes'
          else not notification_private.work_retry_due(c.failures,c.checked_at) end)
      and notification_private.work_store_close_at(r.work_date) + interval '30 minutes' <= now()
    order by r.id limit v_limit
  ), unpaid as (
    select 'sales.pos_unpaid_long'::text,r.id,row_number() over (order by r.id),3
    from public.pos_sales_receipts r
    where exists (select 1 from enabled e where e.type_code = 'sales.pos_unpaid_long')
      and r.payment_status = 1 and r.source = 'cukcuk' and r.is_canceled is not true
      and r.business_date >= v_today - 1 and coalesce(r.status_changed_at,r.ref_date) <= now() - interval '30 minutes'
      and not exists (select 1 from notification_private.work_subjects s
        where s.type_code = 'sales.pos_unpaid_long' and s.subject_id = r.id and s.active)
      and not exists (select 1 from notification_private.work_checks c where c.type_code = 'sales.pos_unpaid_long'
        and c.subject_id = r.id and case when c.failures = 0 then c.checked_at > now() - interval '10 minutes'
          else not notification_private.work_retry_due(c.failures,c.checked_at) end)
    order by r.id limit v_limit
  ), purchases as (
    -- The same bounded source set as ledger_inventory_work_summary_v1 (the existing banner). A decided root
    -- is re-checked only when one of its source rows changed after its last check. A write that committed
    -- around a check may carry an earlier time: such a root is checked once more a minute later, then
    -- it rests until its sources change again (at most two evaluations per change).
    select 'ledger.inventory_purchase_pending'::text,k.root,row_number() over (order by k.root desc),4
    from (
      select x.root,max(x.changed_at) changed_at from (
        select coalesce(l.correction_of_inventory_log_id,l.id) root,greatest(p.updated_at,l.created_at) changed_at
        from public.ledger_inventory_projection_status p
        join public.inventory_logs l on l.id = p.inventory_log_id
        where p.status in ('pending','failed','review_required')
          or (p.status = 'synced' and p.code = 'NOT_A_PURCHASE' and l.reason = 'purchase'
            and l.source = 'quick_save' and l.change_quantity < 0 and l.correction_of_inventory_log_id is null)
        union all
        select substring(c.source_key from 15)::bigint,c.updated_at from public.ledger_candidates c
        where c.source_type = 'inventory_purchase_log' and c.status = 'pending'
          and c.source_key ~ '^inventory-log:[1-9][0-9]{0,15}$'
      ) x group by x.root
    ) k
    where exists (select 1 from enabled e where e.type_code like 'ledger.inventory_purchase_%')
      and not exists (select 1 from notification_private.work_subjects s
        where s.type_code like 'ledger.inventory_purchase_%' and s.subject_id = k.root and s.active)
      and not exists (select 1 from notification_private.work_checks c where c.type_code = 'ledger.inventory_purchase_pending'
        and c.subject_id = k.root and c.checked_at >= coalesce(k.changed_at,'-infinity')
        and case when c.failures = 0
          then c.checked_at >= coalesce(k.changed_at,'-infinity') + interval '1 minute' or c.checked_at > now() - interval '1 minute'
          else not notification_private.work_retry_due(c.failures,c.checked_at) end)
    order by k.root desc limit v_limit
  ), payables as (
    select 'partner.supplier_payment_unconfirmed'::text,p.id,row_number() over (order by p.id desc),5
    from public.ledger_payables p
    join public.ledger_transactions e on e.id = p.expense_transaction_id
    where exists (select 1 from enabled x where x.type_code = 'partner.supplier_payment_unconfirmed')
      and p.status in ('unpaid','partially_paid') and e.status = 'confirmed'
      and e.source_snapshot->>'paymentVerification' = 'pending'
      and not exists (select 1 from notification_private.work_subjects s
        where s.type_code = 'partner.supplier_payment_unconfirmed' and s.subject_id = p.id and s.active)
      and not exists (select 1 from notification_private.work_checks c where c.type_code = 'partner.supplier_payment_unconfirmed'
        and c.subject_id = p.id and c.checked_at >= coalesce(p.updated_at,p.created_at)
        and case when c.failures = 0
          then c.checked_at >= coalesce(p.updated_at,p.created_at) + interval '1 minute' or c.checked_at > now() - interval '1 minute'
          else not notification_private.work_retry_due(c.failures,c.checked_at) end)
    order by p.id desc limit v_limit
  ), current_work as (
    select s.type_code,s.subject_id,row_number() over (order by c.checked_at nulls first,s.type_code,s.subject_id),6
    from notification_private.work_subjects s
    left join notification_private.work_checks c
      on c.type_code = notification_private.work_check_key(s.type_code) and c.subject_id = s.subject_id
    where s.active and s.type_code = any(v_types)
      -- Current work is never left out for good: undecided ones also come back at least hourly.
      and (c.checked_at is null or case when c.failures = 0 then c.checked_at < now() - interval '2 minutes'
        else notification_private.work_retry_due(c.failures,c.checked_at) or c.checked_at < now() - interval '60 minutes' end)
    order by c.checked_at nulls first,s.type_code,s.subject_id limit v_limit
  ), unique_items as (
    select distinct on (notification_private.work_check_key(type_code),subject_id) type_code,subject_id,rn,src
    from (select * from marks union all select * from missing union all select * from unpaid
      union all select * from purchases union all select * from payables union all select * from current_work)
      all_items(type_code,subject_id,rn,src)
    order by notification_private.work_check_key(type_code),subject_id,rn,src
  )
  , picked as (select * from unique_items order by rn,src limit v_limit)
  , renewed as (
    -- Picked for a new transition, a source change or the hourly check of current work (not for its
    -- retry time): earlier failures no longer count, so a new failure is retried from the first delay.
    update notification_private.work_checks c set failures = 0
    from picked x
    where c.type_code = notification_private.work_check_key(x.type_code) and c.subject_id = x.subject_id
      and c.failures > 0 and not notification_private.work_retry_due(c.failures,c.checked_at)
    returning 1
  )
  select coalesce(jsonb_agg(jsonb_build_object('type',type_code,'subject',subject_id) order by rn,src),'[]'::jsonb)
    into v_items
  from picked;
  return jsonb_build_object('status','ok','items',v_items)
    || case when v_owner is not null then jsonb_build_object('lease',v_owner) else '{}'::jsonb end;
end $$;

-- Ends the lease of a write-path type group taken by notification_work_candidates_v1 (only the lease of
-- that owner token: a late release after expiry never ends a newer run's lease) and tells the run
-- whether a write of that group arrived meanwhile on any instance (one more pass then).
create function public.notification_work_release_v1(p_types text[],p_lease uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare v_key text; v_again boolean;
begin
  if p_types is null or cardinality(p_types) = 0 or cardinality(p_types) > 7 or p_lease is null
      or exists (select 1 from unnest(p_types) t where not notification_private.is_work_type(t)) then
    return jsonb_build_object('status','invalid_input');
  end if;
  v_key := (select string_agg(distinct t,',' order by t) from unnest(p_types) t);
  select again into v_again from notification_private.work_gates where group_key = v_key and owner = p_lease for update;
  if not found then return jsonb_build_object('status','not_owner','again',false); end if;
  update notification_private.work_gates set started_at = '-infinity', again = false, owner = null
    where group_key = v_key and owner = p_lease;
  return jsonb_build_object('status','ok','again',coalesce(v_again,false));
end $$;

-- After a successful business write that can end work: decides the named subjects now (also when they
-- were re-checked within the last 2 minutes), from identifiers the write already has. At most 20
-- subjects; each through notification_work_sync_v1 (same locks, same evidence rules), after waiting up to
-- 1 second for a synchronization of the same subject that may have read the state before this write.
-- A subject that still cannot be decided now gets a durable 'change' transition: the marks source of
-- any later sweep finds it (nothing depends on the calling run surviving). Kinds:
--   purchase_log      inventory log ids (purchase or correction) -> their purchase root
--   ledger_candidate  ledger candidate ids of purchase logs -> their purchase root
--   payable_party     party ids -> that party's current supplier-payment occurrences
--   pos_receipt       POS receipt ids -> their unpaid occurrence
create function public.notification_work_sync_targets_v1(p_kind text,p_ids bigint[]) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '1s' as $$
declare v_type text; v_subject bigint; v_results jsonb := '[]'::jsonb; v_sync jsonb;
begin
  if p_kind not in ('purchase_log','ledger_candidate','payable_party','pos_receipt') or p_ids is null
      or cardinality(p_ids) = 0 or cardinality(p_ids) > 20 or exists (select 1 from unnest(p_ids) i where i is null or i < 1) then
    return jsonb_build_object('status','invalid_input');
  end if;
  for v_type,v_subject in
    select distinct t.type_code,t.subject_id from (
      select 'ledger.inventory_purchase_pending'::text type_code,coalesce(l.correction_of_inventory_log_id,l.id) subject_id
      from public.inventory_logs l where p_kind = 'purchase_log' and l.id = any(p_ids)
      union all
      select 'ledger.inventory_purchase_pending',coalesce(l.correction_of_inventory_log_id,l.id)
      from public.ledger_candidates c
      join public.inventory_logs l on l.id = case when c.source_key ~ '^inventory-log:[1-9][0-9]{0,15}$'
        then substring(c.source_key from 15)::bigint end
      where p_kind = 'ledger_candidate' and c.id = any(p_ids) and c.source_type = 'inventory_purchase_log'
      union all
      select s.type_code,s.subject_id from notification_private.work_subjects s
      join public.ledger_payables p on p.id = s.subject_id
      where p_kind = 'payable_party' and s.type_code = 'partner.supplier_payment_unconfirmed' and s.active
        and p.party_id = any(p_ids)
      union all
      select 'sales.pos_unpaid_long',r.id from public.pos_sales_receipts r where p_kind = 'pos_receipt' and r.id = any(p_ids)
    ) t
    order by 1,2 limit 20
  loop
    begin
      -- The same key notification_work_sync_v1 tries (re-entrant within this transaction).
      perform pg_advisory_xact_lock(hashtextextended('notification_work:'
        || case when v_type like 'ledger.inventory_purchase_%' then 'ledger.inventory_purchase' else v_type end
        || ':' || v_subject,20261221));
      v_sync := public.notification_work_sync_v1(v_type,v_subject);
    exception when lock_not_available then
      v_sync := jsonb_build_object('status','busy');
    end;
    if v_sync->>'status' = 'busy' then
      insert into notification_private.work_marks(type_code,subject_id,edge) values (v_type,v_subject,'change');
      v_sync := v_sync || jsonb_build_object('marked',true);
    end if;
    v_results := v_results || jsonb_build_array(jsonb_build_object('type',v_type,'subject',v_subject,'sync',v_sync));
  end loop;
  return jsonb_build_object('status','ok','results',v_results);
end $$;

-- Push only while the occurrence is current, recent and decided under the policy revision still in
-- force (any later policy change, OFF -> ON included, stops it), and the work is still open now.
create function notification_private.work_push_current(p_type text,p_key text,p_subject text,p_at timestamptz)
returns boolean language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  if not notification_private.is_work_type(p_type) then return true; end if;
  if p_type = 'partner.supplier_payment_unconfirmed' then return false; end if;
  if p_at is null or p_at <= now() - interval '1 hour' or p_subject is null or p_subject !~ '^[1-9][0-9]{0,15}$' then
    return false;
  end if;
  if not exists (select 1 from notification_private.work_subjects s
      join notification_private.policies p on p.type_code = s.type_code and p.revision = s.policy_revision
      where s.type_code = p_type and s.subject_id = p_subject::bigint and s.active and s.state = 'created'
        and s.occurred_at = p_at and p_key = notification_private.work_key(s.subject_id,s.generation)) then
    return false;
  end if;
  -- A recorded clear transition not yet consumed also stops it.
  if exists (select 1 from notification_private.work_marks m where m.type_code = p_type
      and m.subject_id = p_subject::bigint and m.edge = 'clear' and m.marked_at > p_at) then
    return false;
  end if;
  return coalesce((select e.state = 'open' from notification_private.work_eval(p_type,p_subject::bigint) e),false);
end $$;

-- Pre-send check (claim -> send window) with the common upper-switch protection: ALL and the type's area
-- ON with the generations the row was enqueued under, no upper change since the work occurred.
create function public.notification_work_push_ready_v1(p_delivery_id bigint,p_claim_token uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select jsonb_build_object('send',exists (
    select 1 from notification_private.push_deliveries d
    join notification_private.notifications n on n.id = d.notification_id and n.status = 'open'
    join notification_private.types t on t.code = n.type_code
    join notification_private.policies p on p.type_code = n.type_code
    join notification_private.type_push_areas ta on ta.type_code = n.type_code
    join notification_private.push_subscriptions s on s.id = d.subscription_id
      and s.status = 'active' and s.user_id = d.user_id and s.expires_at > now()
    join notification_private.push_scopes ga on ga.code = 'ALL' and ga.push_enabled and ga.off_generation = d.scope_all_generation
    join notification_private.push_scopes sa on sa.code = ta.area_code and sa.push_enabled and sa.off_generation = d.scope_area_generation
    left join notification_private.push_devices dv on dv.device_hash = s.device_hash
    cross join lateral notification_private.actor(d.user_id) a
    where d.id = p_delivery_id and d.claim_token = p_claim_token and d.status = 'sending'
      and d.scope_area_code = ta.area_code and d.expires_at > now() + interval '5 seconds'
      and notification_private.is_work_type(n.type_code) and n.type_code <> 'partner.supplier_payment_unconfirmed'
      and dv.retired_at is null and not coalesce(dv.generation > s.device_generation and dv.user_id is distinct from s.user_id,false)
      and notification_private.can_push(t.access_roles,p.enabled,p.push_enabled,p.rules,a.id,a.role,a.part)
      and notification_private.pos_inventory_event_allowed(n.id,n.type_code,a.role,a.part)
      and n.occurred_at > now() - interval '1 hour'
      and notification_private.push_scopes_steady_since(ta.area_code,n.occurred_at)
      and notification_private.work_push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
  ))
$$;

-- Business transition marks. Each trigger fires only on the transition it watches (WHEN). The insert is
-- append-only (no conflict, no wait on a sweep); a 100 ms lock bound and the exception block keep any
-- failure a warning, never an error or a wait of the business write.
create function notification_private.work_mark() returns trigger
language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '100ms' as $$
begin
  if tg_table_name = 'inventory' then
    insert into notification_private.work_marks(type_code,subject_id,edge) values ('inventory.low_stock',new.id,
      case when coalesce(new.is_active,true) and new.low_stock_enabled is true and new.low_stock_threshold is not null
        and coalesce(new.quantity,0) <= new.low_stock_threshold then 'open' else 'clear' end);
  elsif tg_table_name = 'attendance_record_manual_overrides' then
    -- A decision ends the review; revoking it reopens the review.
    insert into notification_private.work_marks(type_code,subject_id,edge) values ('attendance.early_leave_review',
      new.attendance_record_id,
      case when tg_op = 'INSERT' and new.revoked_at is null then 'clear'
        when tg_op = 'UPDATE' and old.revoked_at is null and new.revoked_at is not null then 'open' else 'change' end);
  else
    if new.check_out_at is not null or (tg_op = 'UPDATE' and old.check_out_at is not null) then
      insert into notification_private.work_marks(type_code,subject_id,edge) values ('attendance.early_leave_review',new.id,'change');
    end if;
    if tg_op = 'UPDATE' then
      insert into notification_private.work_marks(type_code,subject_id,edge) values ('attendance.missing_checkout',new.id,
        case when (old.check_out_at is null and new.check_out_at is not null)
            or (coalesce(new.status,'') in ('leave','unauthorized_absence') and coalesce(old.status,'') not in ('leave','unauthorized_absence'))
          then 'clear'
          -- A removed check-out (or a leave turned back into work) reopens it from now.
          when (old.check_out_at is not null and new.check_out_at is null)
            or (coalesce(old.status,'') in ('leave','unauthorized_absence') and coalesce(new.status,'') not in ('leave','unauthorized_absence'))
          then 'open' else 'change' end);
    end if;
  end if;
  return null;
exception when others then
  raise warning 'Work notification mark skipped (%)', SQLSTATE;
  return null;
end $$;

create trigger inventory_low_stock_work_mark_insert
after insert on public.inventory
for each row when (coalesce(new.is_active,true) and new.low_stock_enabled is true
  and new.low_stock_threshold is not null and coalesce(new.quantity,0) <= new.low_stock_threshold)
execute function notification_private.work_mark();
create trigger inventory_low_stock_work_mark_update
after update of quantity,low_stock_threshold,low_stock_enabled,is_active on public.inventory
for each row when ((coalesce(old.is_active,true) and old.low_stock_enabled is true
    and old.low_stock_threshold is not null and coalesce(old.quantity,0) <= old.low_stock_threshold)
  is distinct from (coalesce(new.is_active,true) and new.low_stock_enabled is true
    and new.low_stock_threshold is not null and coalesce(new.quantity,0) <= new.low_stock_threshold))
execute function notification_private.work_mark();
create trigger attendance_work_mark_insert
after insert on public.attendance_records
for each row when (new.check_out_at is not null)
execute function notification_private.work_mark();
create trigger attendance_work_mark_update
after update of check_in_at,check_out_at,status,work_date,user_id on public.attendance_records
for each row when (old.check_in_at is distinct from new.check_in_at or old.check_out_at is distinct from new.check_out_at
  or old.status is distinct from new.status or old.work_date is distinct from new.work_date
  or old.user_id is distinct from new.user_id)
execute function notification_private.work_mark();
create trigger attendance_override_work_mark
after insert or update of revoked_at,override_action,decision_threshold_at,decision_grace_minutes
on public.attendance_record_manual_overrides
for each row when (new.override_metric = 'early_leave')
execute function notification_private.work_mark();

-- Keep the applied common gates and their grants; add the work guards at one anchor each.
-- Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.enqueue_push_deliveries()',
      $old$and notification_private.push_scopes_steady_since(ta.area_code, n.occurred_at)$old$,
      $new$and n.type_code <> 'partner.supplier_payment_unconfirmed'
    and notification_private.work_push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
    and notification_private.push_scopes_steady_since(ta.area_code, n.occurred_at)$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$when a.id is null then 'recipient_inactive'$old$,
      $new$when g.type_code='partner.supplier_payment_unconfirmed' then 'not_allowed'
      when notification_private.is_work_type(g.type_code) and not exists (
        select 1 from notification_private.notifications wn where wn.id=r.notification_id
          and notification_private.work_push_current(wn.type_code,wn.dedupe_key,wn.subject_id,wn.occurred_at)
      ) then 'resolved'
      when a.id is null then 'recipient_inactive'$new$),
    ('public.notification_push_device_preference_ready_v1(bigint,uuid)',
      $old$    else return jsonb_build_object('send', v_type is not null);$old$,
      $new$    when 'attendance.early_leave_review', 'attendance.missing_checkout', 'ledger.inventory_purchase_pending',
      'ledger.inventory_purchase_review', 'inventory.low_stock', 'sales.pos_unpaid_long' then
      return public.notification_work_push_ready_v1(p_delivery_id, p_claim_token);
    when 'partner.supplier_payment_unconfirmed' then return jsonb_build_object('send', false);
    else return jsonb_build_object('send', v_type is not null);$new$),
    ('public.notification_policy_update_v1(bigint,text,integer,jsonb)',
      $old$  v_rules := notification_private.normalize_rules(p_policy -> 'rules');$old$,
      $new$  if p_type_code='partner.supplier_payment_unconfirmed' and p_policy->>'pushEnabled'='true' then
    return jsonb_build_object('status','invalid_input');
  end if;
  v_rules := notification_private.normalize_rules(p_policy -> 'rules');$new$),
    -- Low stock: owner/master/manager; a leader only while the item belongs to the leader's part.
    ('notification_private.pos_inventory_event_allowed(bigint,text,text,text)',
      $old$select case when p_type <> 'inventory.pos_deduction_pending' then true$old$,
      $new$select case when p_type = 'inventory.low_stock' then p_role in ('owner', 'master', 'manager')
      or (p_role = 'leader' and p_part in ('hall', 'bar', 'kitchen', 'etc') and exists (
        select 1 from notification_private.notifications n
        join public.inventory i on i.id = case when n.subject_id ~ '^[1-9][0-9]{0,15}$' then n.subject_id::bigint end
        where n.id = p_id and notification_private.norm(i.part::text) = p_part))
    when p_type <> 'inventory.pos_deduction_pending' then true$new$)
  ) p(signature,anchor,replacement) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,'')) <> length(change.anchor) then
      raise exception 'Unexpected work notification baseline: %',change.signature;
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

revoke all on function notification_private.is_work_type(text),notification_private.work_key(bigint,integer),
  notification_private.work_business_date(timestamptz),notification_private.work_store_close_at(date),
  notification_private.work_text(text,text),notification_private.work_number(numeric),
  notification_private.work_eval(text,bigint),notification_private.work_close(text,bigint,timestamptz),
  notification_private.work_sync_one(text,bigint),notification_private.work_check_key(text),
  notification_private.work_retry_due(smallint,timestamptz),notification_private.work_check_set(text,bigint,boolean),
  notification_private.work_push_current(text,text,text,timestamptz),notification_private.work_mark()
from public,anon,authenticated,service_role;
revoke all on function public.notification_work_sync_v1(text,bigint),public.notification_work_candidates_v1(integer,boolean,text[],uuid),
  public.notification_work_push_ready_v1(bigint,uuid),public.notification_work_release_v1(text[],uuid),
  public.notification_work_sync_targets_v1(text,bigint[])
from public,anon,authenticated;
grant execute on function public.notification_work_sync_v1(text,bigint),public.notification_work_candidates_v1(integer,boolean,text[],uuid),
  public.notification_work_push_ready_v1(bigint,uuid),public.notification_work_release_v1(text[],uuid),
  public.notification_work_sync_targets_v1(text,bigint[])
to service_role;

commit;
