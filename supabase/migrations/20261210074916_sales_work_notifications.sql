-- Capture Sales work at committed writer boundaries. No backfill or policy activation.
set local lock_timeout='2s';

insert into notification_private.types(code,domain,access_roles,default_severity) values
  ('sales.payment_mismatch','sales',array['owner','master','manager'],'warning'),
  ('sales.business_day_close_blocked','sales',array['owner','master'],'warning');
insert into notification_private.policies(type_code,enabled,in_app_enabled,push_enabled,rules)
select code,false,true,false,'{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb
from notification_private.types where code in ('sales.payment_mismatch','sales.business_day_close_blocked');
insert into notification_private.type_push_areas(type_code,area_code,requires_occurred_at)
values ('sales.payment_mismatch','SALES',true),('sales.business_day_close_blocked','SALES',true);

create schema sales_work_private;
revoke all on schema sales_work_private from public,anon,authenticated,service_role;

create table sales_work_private.incidents (
  type_code text not null,
  subject_id text not null,
  business_date date not null,
  generation uuid not null default gen_random_uuid(),
  occurred_at timestamptz not null,
  reason text not null check (reason in ('payment','pending_payment','financial_drift','ledger_amount')),
  closure_id bigint,
  policy_revision integer,
  notification_id bigint,
  close_sync_run_id bigint,
  close_check_id bigint,
  resolved_at timestamptz,
  resolved_xid xid8,
  primary key (generation)
);
alter table sales_work_private.incidents enable row level security;
create unique index sales_work_incident_open_idx on sales_work_private.incidents(type_code,subject_id)
  where resolved_at is null;

-- A source baseline is written only by the successful reconciliation writer. A receipt
-- header revision or change of native payment payload invalidates it before any next use.
create table sales_work_private.payment_baselines (
  receipt_id bigint primary key references public.pos_sales_receipts(id) on delete cascade,
  business_date date not null,
  expected numeric[],
  header_tag text
);
alter table sales_work_private.payment_baselines enable row level security;
create index sales_work_incomplete_payment_idx on sales_work_private.payment_baselines(business_date)
  where expected is null;

create function sales_work_private.is_sales_type(p_type text) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select coalesce(p_type in ('sales.payment_mismatch','sales.business_day_close_blocked'),false)
$$;

create function sales_work_private.event_key(p_type text,p_subject text,p_generation uuid) returns text
language sql immutable set search_path=pg_catalog as $$
  select case p_type when 'sales.payment_mismatch' then 'receipt:'||p_subject||':payment:'
    else 'business-day:'||p_subject||':close:' end ||p_generation
$$;

create function sales_work_private.payment_buckets(p_rows jsonb) returns numeric[]
language sql immutable set search_path=pg_catalog as $$
  select case when count(*) filter (where bucket is null or amount is null or amount<0
      or amount<>trunc(amount) or amount>9007199254740991)>0 then null
    else array[coalesce(sum(amount),0),coalesce(sum(amount) filter(where bucket='cash'),0),
      coalesce(sum(amount) filter(where bucket='transfer'),0),coalesce(sum(amount) filter(where bucket='card'),0),
      coalesce(sum(amount) filter(where bucket='other'),0)] end
  from (select pos_sales_close_private.payment_bucket(payment_type,payment_name,card_name) bucket,amount
    from jsonb_to_recordset(p_rows) as p(payment_type integer,payment_name text,card_name text,amount numeric)
    limit 65) payments
  having count(*)<=64
$$;

create function sales_work_private.receipt_header(r public.pos_sales_receipts) returns text
language sql stable set search_path=pg_catalog as $$
  select encode(sha256(convert_to(jsonb_build_array(r.business_date,r.revision,r.payment_status,r.is_canceled,
    r.final_amount,r.is_modified,r.raw_json->'SAInvoicePayments',r.raw_json->'saInvoicePayments',
    r.raw_json->'Payments',r.raw_json->'payments')::text,'UTF8')),'hex')
$$;

create function sales_work_private.payment_fact(p_receipt bigint) returns boolean
language plpgsql stable set search_path=pg_catalog as $$
declare r public.pos_sales_receipts%rowtype; expected numeric[]; actual numeric[]; rows jsonb; wrong_date boolean;
begin
  select * into r from public.pos_sales_receipts where id=p_receipt;
  if not found then return null; end if;
  if r.is_canceled is true then return false; end if;
  if r.payment_status is distinct from 3 or r.final_amount is null or r.final_amount<0
    or r.final_amount<>trunc(r.final_amount) or r.inventory_deduction_processing_paused is true
    or r.inventory_deduction_processing_error='admin_edit_failed'
    or exists(select 1 from public.pos_sales_sync_runs where business_date=r.business_date
      and source='cukcuk' and status='running') then return null; end if;
  select b.expected into expected from sales_work_private.payment_baselines b where b.receipt_id=p_receipt
    and b.header_tag=sales_work_private.receipt_header(r);
  if expected is null then return null; end if;
  select coalesce(jsonb_agg(jsonb_build_object('payment_type',p.payment_type,'payment_name',p.payment_name,
    'card_name',p.card_name,'amount',p.amount)),'[]'::jsonb),
    bool_or(p.business_date is distinct from r.business_date) into rows,wrong_date
  from (select * from public.pos_sales_receipt_payments where receipt_id=p_receipt limit 65) p;
  if wrong_date then return null; end if;
  actual:=sales_work_private.payment_buckets(rows);
  if actual is null then return null; end if;
  return r.final_amount<>actual[1] or actual<>expected;
end $$;

create function sales_work_private.latest_close(p_date date) returns bigint
language sql stable set search_path=pg_catalog as $$
  select id from public.pos_sales_business_day_closures where business_date=p_date order by revision desc limit 1
$$;

create function sales_work_private.ledger_fact(p_date date,p_closure bigint) returns boolean
language sql stable set search_path=pg_catalog as $$
  with expected as (
    select value->>'bucket' bucket,(value->>'amount')::numeric amount
    from public.pos_sales_business_day_closures c
    cross join lateral jsonb_array_elements(c.source_snapshot->'rows')
    where c.id=p_closure and c.business_date=p_date
  )
  select case when count(*)<>4 or count(distinct e.bucket)<>4 or count(e.amount)<>4
    or bool_or(m.total is null) then null
    else bool_or(case when e.amount=0 then t.status='confirmed' and
        (t.amount<>0 or m.total<>0)
      else t.id is null or t.status is distinct from 'confirmed'
        or t.amount is distinct from e.amount or m.total is distinct from e.amount end) end
  from expected e
  left join public.ledger_transactions t on t.source_type='pos_sales_daily_payment'
    and t.source_key='pos:'||p_date||':'||e.bucket and t.business_date=p_date
  left join lateral (
    select case when count(*)<=64 then coalesce(sum(amount),0) end total
    from (select amount from public.ledger_movements where transaction_id=t.id limit 65) capped
  ) m on true
$$;

-- Pending is a distinct business reason. A source-invalid result alone cannot create it.
create function sales_work_private.has_pending(p_date date) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select 1 from public.pos_sales_receipts where business_date=p_date
    and source='cukcuk' and payment_status=1 and is_canceled is not true)
$$;

create function sales_work_private.sync_running(p_date date) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select 1 from public.pos_sales_sync_runs where business_date=p_date
    and source='cukcuk' and status='running')
$$;

-- A financial check can become stale before the app sees its response. Record committed
-- economic changes only, and match the marker at enqueue/claim/send. No multi-day reads.
create table sales_work_private.day_changes (
  business_date date not null,
  changed_xid xid8 not null,
  closure_id bigint not null,
  occurred_at timestamptz not null,
  policy_revision integer,
  audience jsonb,
  primary key (business_date,changed_xid)
);
alter table sales_work_private.day_changes enable row level security;
alter table sales_work_private.incidents add column checked_xid xid8,
  add column checked_snapshot pg_snapshot, add column audience jsonb,
  add column recovery_attempted boolean not null default false, add column source_change_xid xid8;
create index sales_work_incidents_date_idx on sales_work_private.incidents(type_code,business_date,subject_id)
  where resolved_at is null;
create index sales_work_day_changes_closure_idx on sales_work_private.day_changes(closure_id,changed_xid);

create function sales_work_private.current_fact(s sales_work_private.incidents) returns boolean
language plpgsql stable set search_path=pg_catalog as $$
begin
  if s.reason='payment' then return sales_work_private.payment_fact(s.subject_id::bigint); end if;
  if s.closure_id is distinct from sales_work_private.latest_close(s.business_date) then return false; end if;
  if s.reason='pending_payment' then
    return not sales_work_private.sync_running(s.business_date) and sales_work_private.has_pending(s.business_date);
  end if;
  if s.reason='ledger_amount' then return sales_work_private.ledger_fact(s.business_date,s.closure_id); end if;
  if sales_work_private.ledger_fact(s.business_date,s.closure_id) is true then return true; end if;
  return s.checked_snapshot is not null and exists(select 1 from sales_work_private.day_changes d
      where d.business_date=s.business_date and d.closure_id=s.closure_id and d.changed_xid=s.source_change_xid)
    and not exists(select 1 from sales_work_private.day_changes d
      where d.business_date=s.business_date and d.changed_xid>=pg_snapshot_xmin(s.checked_snapshot)
        and d.changed_xid is distinct from s.checked_xid
        and not pg_visible_in_snapshot(d.changed_xid,s.checked_snapshot))
    and not sales_work_private.sync_running(s.business_date);
end $$;

create function sales_work_private.push_current(p_type text,p_key text,p_subject text,p_at timestamptz)
returns boolean language sql stable set search_path=pg_catalog as $$
  select case when not sales_work_private.is_sales_type(p_type) then true
    else exists(
      select 1 from sales_work_private.incidents s
      join notification_private.policies p on p.type_code=s.type_code and p.revision=s.policy_revision
      where s.subject_id=p_subject and s.type_code=p_type and s.occurred_at=p_at and s.resolved_at is null
        and p_key=sales_work_private.event_key(s.type_code,s.subject_id,s.generation)
        and sales_work_private.current_fact(s) is true)
  end
$$;

create function sales_work_private.audience_for(p_type text) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select case when count(*)<=128 then coalesce(jsonb_object_agg(id::text,epoch),'{}') end
  from (select u.id,u.xmin::text epoch from public.users u
    join notification_private.policies p on p.type_code=p_type
    join notification_private.types nt on nt.code=p_type
    cross join lateral notification_private.actor(u.id) a
    where u.username is distinct from 'pos'
      and notification_private.can_see(nt.access_roles,true,true,p.rules,a.id,a.role,a.part)
    limit 129) recipients
$$;

create function sales_work_private.recipient_current(p_type text,p_subject text,p_key text,p_user bigint,p_epoch text)
returns boolean language sql stable set search_path=pg_catalog as $$
  select case when not sales_work_private.is_sales_type(p_type) then true else exists(
    select 1 from sales_work_private.incidents s where s.type_code=p_type and s.subject_id=p_subject
      and s.resolved_at is null
      and sales_work_private.event_key(p_type,p_subject,s.generation)=p_key
      and s.audience->>p_user::text=p_epoch
  ) end
$$;

-- Call only with evidence from a writer in this transaction. All operations on one
-- subject use the same non-blocking gate. Contention is unknown; it cannot publish.
create function sales_work_private.observe(p_type text,p_subject text,p_date date,p_reason text,
  p_closure bigint,p_problem boolean,p_since timestamptz default null,p_revision integer default null,
  p_audience jsonb default null,p_snapshot pg_snapshot default null,
  p_sync_run bigint default null,p_close_check bigint default null) returns void
language plpgsql set search_path=pg_catalog set lock_timeout='40ms' as $$
declare s sales_work_private.incidents%rowtype; policy notification_private.policies%rowtype;
  event_key text; event jsonb; payload jsonb; recipients jsonb; proof xid8;
begin
  if p_problem is null or not pg_try_advisory_xact_lock(hashtextextended(p_type||':'||p_subject,0)) then return; end if;
  select * into s from sales_work_private.incidents where type_code=p_type and subject_id=p_subject
    and resolved_at is null for update nowait;
  if s.generation is not null and not p_problem then
    update sales_work_private.incidents set resolved_at=clock_timestamp(),resolved_xid=pg_current_xact_id()
      where generation=s.generation;
    if s.notification_id is not null then
      perform public.notification_resolve_v1(s.notification_id,p_type,
        sales_work_private.event_key(p_type,p_subject,s.generation),'sales_fact_cleared',null);
    end if;
    return;
  end if;
  if not p_problem then return; end if;
  if p_reason='financial_drift' then
    select changed_xid into proof from sales_work_private.day_changes where closure_id=p_closure order by changed_xid desc limit 1;
  end if;
  if s.generation is not null then
    -- Follow the latest proof within the same unresolved economic incident.
    if s.reason is distinct from 'financial_drift' or p_reason is distinct from 'ledger_amount' then
      update sales_work_private.incidents set checked_xid=pg_current_xact_id(),
        checked_snapshot=coalesce(p_snapshot,pg_current_snapshot()),closure_id=p_closure,reason=p_reason,
        source_change_xid=proof
        where generation=s.generation returning * into s;
    end if;
    if s.notification_id is not null or s.recovery_attempted or s.policy_revision is null
      or s.occurred_at<now()-interval '15 minutes' then return; end if;
    -- One retry, only from the persisted generation and its original audience.
    update sales_work_private.incidents set recovery_attempted=true,checked_xid=pg_current_xact_id()
      where generation=s.generation;
  else

  -- Lock current policy against a concurrent transition until the business fact
  -- commits. A policy updated after this transaction began is ambiguous.
  begin
    select * into policy from notification_private.policies where type_code=p_type for share nowait;
  exception when lock_not_available then
    policy:=null;
  end;
  if policy.enabled then
    recipients:=case when p_since is null then sales_work_private.audience_for(p_type) else p_audience end;
  end if;
  insert into sales_work_private.incidents(type_code,subject_id,business_date,occurred_at,reason,closure_id,
    policy_revision,checked_xid,checked_snapshot,audience,close_sync_run_id,close_check_id,source_change_xid)
  values(p_type,p_subject,p_date,coalesce(p_since,transaction_timestamp()),p_reason,p_closure,
    case when policy.enabled and policy.updated_at<=coalesce(p_since,transaction_timestamp())
      and recipients is not null and (p_since is null or p_revision=policy.revision) then policy.revision end,
    pg_current_xact_id(),coalesce(p_snapshot,pg_current_snapshot()),recipients,p_sync_run,p_close_check,proof)
  returning * into s;
  end if;
  if s.policy_revision is null then return; end if;
  begin
  if not pg_try_advisory_xact_lock(20261126,1) then return; end if;
  perform 1 from notification_private.push_scopes where code in ('ALL','SALES') order by code for share nowait;
  event_key:=sales_work_private.event_key(p_type,p_subject,s.generation);
  payload:=case when p_reason='payment' then jsonb_build_object(
    'titleKo','POS 결제 불일치','titleVi','Thanh toán POS không khớp',
    'bodyKo','영수증의 결제 내역을 확인해 주세요.','bodyVi','Vui lòng kiểm tra thanh toán trên hóa đơn.',
    'subjectType','sales_receipt','subjectId',p_subject,
    'href','/admin/sales/receipts?businessDate='||p_date||'&receiptId='||p_subject)
    else jsonb_build_object(
    'titleKo','영업 마감 확인 필요','titleVi','Cần kiểm tra chốt ngày',
    'bodyKo','해당 영업일의 마감 상태를 확인해 주세요.','bodyVi','Vui lòng kiểm tra trạng thái chốt ngày.',
    'subjectType','sales_business_day','subjectId',p_subject,'href','/admin/sales?businessDate='||p_date) end;
  event:=public.notification_upsert_v2(p_type,event_key,payload,s.occurred_at);
  if event->>'status'='created' then
    update sales_work_private.incidents set notification_id=(event->>'id')::bigint
    where generation=s.generation;
  end if;
  exception when others then
    -- Keep the occurrence even if publication fails. It must never be silently
    -- recreated using a later policy or recipient set.
    raise warning 'Sales notification publication failed (%)',sqlstate;
  end;
end $$;

create function sales_work_private.resolve_pending_if_clear(p_date date) returns void
language plpgsql set search_path=pg_catalog as $$
declare close_id bigint;
begin
  select closure_id into close_id from sales_work_private.incidents
  where type_code='sales.business_day_close_blocked' and subject_id=p_date::text
    and reason='pending_payment' and resolved_at is null;
  if found and not sales_work_private.sync_running(p_date) and not sales_work_private.has_pending(p_date) then
    perform sales_work_private.observe('sales.business_day_close_blocked',p_date::text,p_date,'pending_payment',close_id,false);
  end if;
end $$;

create function sales_work_private.capture_payment(p_receipt bigint,p_snapshot jsonb,p_native jsonb) returns void
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare v_expected numeric[]; native_rows jsonb; supplied_rows jsonb; v_date date; tag text;
begin
  select r.business_date,sales_work_private.receipt_header(r) into v_date,tag from public.pos_sales_receipts r where r.id=p_receipt
    and r.raw_json=p_native and r.source='cukcuk' and r.is_modified is not true
    and r.payment_status=3 and r.is_canceled is not true;
  if not found then return; end if;
  if jsonb_array_length(p_snapshot)<=64 then
    native_rows:=coalesce(p_native->'SAInvoicePayments',p_native->'saInvoicePayments',p_native->'Payments',p_native->'payments');
    select coalesce(jsonb_agg(value->'raw_json' order by ordinal),'[]'::jsonb) into supplied_rows
    from jsonb_array_elements(p_snapshot) with ordinality as x(value,ordinal);
    if native_rows=supplied_rows and not exists(
      select 1 from jsonb_each(p_native) f
      where key in ('SAInvoicePayments','saInvoicePayments','Payments','payments') and value<>native_rows
    ) then v_expected:=sales_work_private.payment_buckets(p_snapshot); end if;
  end if;
  if exists(select 1 from sales_work_private.payment_baselines b where b.receipt_id=p_receipt
    and b.business_date=v_date and b.header_tag=tag and b.expected is not distinct from v_expected) then return; end if;
  insert into sales_work_private.payment_baselines(receipt_id,business_date,expected,header_tag)
  values (p_receipt,v_date,v_expected,tag)
  on conflict(receipt_id) do update set expected=excluded.expected,business_date=excluded.business_date,
    header_tag=excluded.header_tag;
  if v_expected is not null then perform sales_work_private.resolve_pending_if_clear(v_date); end if;
exception when others then
  raise warning 'Sales reconciliation evidence unavailable (%)',sqlstate;
end $$;

create function sales_work_private.mark_day(p_date date) returns void
language plpgsql set search_path=pg_catalog as $$
declare v_close bigint; revision integer; audience jsonb;
begin
  v_close:=sales_work_private.latest_close(p_date);
  if v_close is null or exists(select 1 from sales_work_private.day_changes
    where business_date=p_date and changed_xid=pg_current_xact_id_if_assigned()) then return; end if;
  begin
    select p.revision into revision from notification_private.policies p
      where p.type_code='sales.business_day_close_blocked' and p.enabled
        and p.updated_at<=transaction_timestamp() for share nowait;
    if revision is not null then
      audience:=sales_work_private.audience_for('sales.business_day_close_blocked');
    end if;
  exception when lock_not_available then revision:=null;
  end;
  insert into sales_work_private.day_changes values
    (p_date,pg_current_xact_id(),v_close,transaction_timestamp(),revision,audience);
end
$$;

create function sales_work_private.receipt_change() returns trigger
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare r public.pos_sales_receipts%rowtype;
begin
  r:=case when tg_op='DELETE' then old else new end;
  if tg_op='UPDATE' and
    (old.business_date,old.payment_status,old.is_canceled,old.final_amount,old.revision,old.is_modified,
      old.raw_json->'SAInvoicePayments',old.raw_json->'saInvoicePayments',old.raw_json->'Payments',old.raw_json->'payments')
    is not distinct from
    (new.business_date,new.payment_status,new.is_canceled,new.final_amount,new.revision,new.is_modified,
      new.raw_json->'SAInvoicePayments',new.raw_json->'saInvoicePayments',new.raw_json->'Payments',new.raw_json->'payments')
    then return null; end if;
  if tg_op='UPDATE' then
    if old.business_date is distinct from new.business_date then perform sales_work_private.mark_day(old.business_date); end if;
  end if;
  if tg_op<>'DELETE' and r.payment_status=3 and r.is_canceled is not true then
    insert into sales_work_private.payment_baselines(receipt_id,business_date,expected)
      values (r.id,r.business_date,null)
    on conflict(receipt_id) do update set business_date=excluded.business_date,expected=null,header_tag=null;
  elsif tg_op='UPDATE' then
    delete from sales_work_private.payment_baselines where receipt_id=r.id;
  end if;
  perform sales_work_private.mark_day(r.business_date);
  if tg_op='DELETE' or r.is_canceled is true then
    perform sales_work_private.observe('sales.payment_mismatch',r.id::text,r.business_date,'payment',null,false);
  end if;
  -- Resolving the notification leaves the existing needs-close banner in place.
  if (tg_op='UPDATE' or tg_op='DELETE') and old.source='cukcuk' and old.payment_status=1
    and old.is_canceled is not true and (tg_op='DELETE' or r.is_canceled is true) then
    perform sales_work_private.resolve_pending_if_clear(old.business_date);
  end if;
  return null;
exception when others then
  raise warning 'Sales receipt work evidence unavailable (%)',sqlstate;
  return null;
end $$;

create function sales_work_private.payment_changed() returns trigger
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare p public.pos_sales_receipt_payments%rowtype;
begin
  if tg_op='UPDATE' and
    (old.receipt_id,old.business_date,old.amount,pos_sales_close_private.payment_bucket(old.payment_type,old.payment_name,old.card_name))
    is not distinct from
    (new.receipt_id,new.business_date,new.amount,pos_sales_close_private.payment_bucket(new.payment_type,new.payment_name,new.card_name))
    then return null; end if;
  p:=case when tg_op='DELETE' then old else new end;
  perform sales_work_private.mark_day(p.business_date);
  if tg_op='UPDATE' and old.business_date is distinct from new.business_date then
    perform sales_work_private.mark_day(old.business_date);
  end if;
  return null;
exception when others then
  raise warning 'Sales payment change evidence unavailable (%)',sqlstate;
  return null;
end $$;

create function sales_work_private.check_payment(p_receipt bigint,p_date date) returns void
language plpgsql set search_path=pg_catalog set lock_timeout='40ms' as $$
begin
  if not exists(select 1 from sales_work_private.payment_baselines where receipt_id=p_receipt) then return; end if;
  perform sales_work_private.observe('sales.payment_mismatch',p_receipt::text,p_date,'payment',null,
    sales_work_private.payment_fact(p_receipt));
exception when others then
  raise warning 'Sales payment work check unavailable (%)',sqlstate;
end $$;

create function sales_work_private.payment_committed() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='UPDATE' and
    (old.receipt_id,old.business_date,old.amount,pos_sales_close_private.payment_bucket(old.payment_type,old.payment_name,old.card_name))
    is not distinct from
    (new.receipt_id,new.business_date,new.amount,pos_sales_close_private.payment_bucket(new.payment_type,new.payment_name,new.card_name))
    then return null; end if;
  if tg_op<>'INSERT' then perform sales_work_private.check_payment(old.receipt_id,old.business_date); end if;
  if tg_op='INSERT' or (tg_op='UPDATE' and old.receipt_id is distinct from new.receipt_id) then
    perform sales_work_private.check_payment(new.receipt_id,new.business_date);
  end if;
  return null;
end $$;

create trigger sales_work_receipt_change after insert or delete or
  update of business_date,payment_status,is_canceled,final_amount,revision,is_modified,raw_json on public.pos_sales_receipts
for each row execute function sales_work_private.receipt_change();
create trigger sales_work_payment_change after insert or update or delete on public.pos_sales_receipt_payments
for each row execute function sales_work_private.payment_changed();
create constraint trigger sales_work_payment_committed after insert or update or delete on public.pos_sales_receipt_payments
deferrable initially deferred for each row execute function sales_work_private.payment_committed();

create function sales_work_private.amounts(p_snapshot jsonb) returns numeric[]
language sql immutable set search_path=pg_catalog as $$
  select case when jsonb_typeof(p_snapshot->'receiptTotal')='number'
    and (select count(*)=4 from jsonb_each(p_snapshot->'totalsByBucket')
      where key in ('cash','transfer','card','other') and jsonb_typeof(value)='number')
    then array[(p_snapshot->>'receiptTotal')::numeric,(p_snapshot#>>'{totalsByBucket,cash}')::numeric,
      (p_snapshot#>>'{totalsByBucket,transfer}')::numeric,(p_snapshot#>>'{totalsByBucket,card}')::numeric,
      (p_snapshot#>>'{totalsByBucket,other}')::numeric] end
$$;

create function sales_work_private.manual_payment_completed() returns trigger
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare r public.pos_sales_receipts%rowtype; method text; cash numeric:=0; transfer numeric:=0;
  other_amount numeric:=0; observed_count integer; v_split numeric;
begin
  if tg_table_name='pos_sales_receipt_modifications' then
    select * into r from public.pos_sales_receipts where id=new.receipt_id and revision=new.revision_after;
    if not found or r.payment_status<>3 or r.is_canceled is true or r.is_modified is not true then return null; end if;
    method:=coalesce(new.after_state#>>'{pendingResolution,paymentMethod}',new.after_state->>'paymentMethod');
    if method='split' then
      -- The audit establishes the authorized split and request identity. Cash
      -- received is a different field and must never stand in for allocation.
      select count(*),max(amount) filter(where raw_json->>'splitPart'='cash')
        into observed_count,v_split from public.pos_sales_receipt_payments
      where receipt_id=r.id and source='manual' and raw_json->>'requestId'=new.request_id::text
        and raw_json->>'splitPart' in ('cash','other');
      if observed_count<>2 or v_split is null or v_split<=0 or v_split>=r.final_amount then return null; end if;
    end if;
  else
    r:=new;
    select min(raw_json->>'paymentMethod'),count(*) into method,observed_count
    from public.pos_sales_receipt_payments where receipt_id=r.id and source='manual'
      and raw_json->>'source'='manual-receipt-create' and synced_at=r.synced_at;
    if observed_count<>1 then return null; end if;
  end if;
  case method
    when 'cash' then cash:=r.final_amount;
    when 'transfer' then transfer:=r.final_amount;
    when 'other' then other_amount:=r.final_amount;
    when 'split' then cash:=v_split; other_amount:=r.final_amount-v_split;
    else return null;
  end case;
  if r.final_amount is null or r.final_amount<0 or r.final_amount<>trunc(r.final_amount) then return null; end if;
  insert into sales_work_private.payment_baselines(receipt_id,business_date,expected,header_tag)
  values(r.id,r.business_date,array[r.final_amount,cash,transfer,0::numeric,other_amount],
    sales_work_private.receipt_header(r))
  on conflict(receipt_id) do update set expected=excluded.expected,header_tag=excluded.header_tag;
  perform sales_work_private.check_payment(r.id,r.business_date);
  if tg_table_name='pos_sales_receipt_modifications' then
    if new.after_state#>>'{pendingResolution,resolution}'='paid' then
      perform sales_work_private.resolve_pending_if_clear(r.business_date);
    end if;
  end if;
  return null;
exception when others then
  raise warning 'Sales manual payment evidence unavailable (%)',sqlstate;
  return null;
end $$;

create trigger sales_work_manual_payment_audit after insert on public.pos_sales_receipt_modifications
for each row execute function sales_work_private.manual_payment_completed();
create trigger sales_work_manual_receipt_complete after update of inventory_deduction_auto_eligible_at on public.pos_sales_receipts
for each row when (new.source='manual' and new.is_modified is not true and new.is_canceled is not true
  and new.payment_status=3 and new.raw_json->>'source'='manual-receipt-create'
  and new.inventory_deduction_auto_eligible_at=new.synced_at
  and old.inventory_deduction_auto_eligible_at is distinct from new.inventory_deduction_auto_eligible_at)
execute function sales_work_private.manual_payment_completed();

create function sales_work_private.reconcile_open_payments() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare work record;
begin
  perform sales_work_private.resolve_pending_if_clear(new.business_date);
  for work in select subject_id from sales_work_private.incidents
    where type_code='sales.payment_mismatch' and business_date=new.business_date and resolved_at is null
    order by subject_id limit 8
  loop
    perform sales_work_private.check_payment(work.subject_id::bigint,new.business_date);
  end loop;
  return null;
exception when others then
  raise warning 'Sales sync work recovery unavailable (%)',sqlstate;
  return null;
end $$;
create trigger sales_work_sync_completed after update of status on public.pos_sales_sync_runs
for each row when (old.status='running' and new.status='success' and new.source='cukcuk'
  and new.source_complete is true and new.error_message is null)
execute function sales_work_private.reconcile_open_payments();

-- If each changed receipt's closure allocation equals the independent reconciled
-- baseline, the erroneous current allocations explain the entire day variance.
-- A co-dated independent accounting error or unproven receipt never merges.
create function sales_work_private.same_payment_cause(p_closed jsonb,p_current jsonb) returns boolean
language sql stable set search_path=pg_catalog as $$
  with item as (
    select false live,value from jsonb_array_elements(p_closed->'payments')
    union all select true,value from jsonb_array_elements(p_current->'payments')
  ), allocations as (
    select (value->>'receiptId')::bigint receipt_id,live,
      sales_work_private.payment_buckets(jsonb_agg(jsonb_build_object(
        'payment_type',value->'paymentType','payment_name',value->'paymentName',
        'card_name',value->'cardName','amount',value->'amount'))) buckets
    from item group by 1,2
  ), changed as (
    select coalesce(c.receipt_id,a.receipt_id) receipt_id,c.buckets before,a.buckets after
    from (select * from allocations where not live) c
    full join (select * from allocations where live) a using(receipt_id)
    where c.buckets is distinct from a.buckets or c.buckets is null or a.buckets is null
  )
  select coalesce(bool_and(coalesce(changed.before=b.expected and changed.after[1]=b.expected[1]
      and sales_work_private.payment_fact(changed.receipt_id) is true,false)),false)
  from changed left join sales_work_private.payment_baselines b using(receipt_id)
$$;

-- Use the validated source already available to the close writer. A stale check
-- or a supplied error string cannot create an occurrence.
create function sales_work_private.check_close(p_date date,p_result text,p_snapshot jsonb,p_closure bigint,
  p_fence pg_snapshot default null,p_sync_run bigint default null,p_close_check bigint default null)
returns void language plpgsql set search_path=pg_catalog set lock_timeout='40ms' as $$
declare closed_snapshot jsonb; actual numeric[]; expected numeric[]; problem boolean;
  kind text; t constant text:='sales.business_day_close_blocked';
  v_since timestamptz; v_revision integer; v_audience jsonb;
begin
  if p_result='pending_payment' then
    if sales_work_private.latest_close(p_date) is null and sales_work_private.has_pending(p_date)
      and not sales_work_private.sync_running(p_date) then
      perform sales_work_private.observe(t,p_date::text,p_date,'pending_payment',null,true,
        p_sync_run=>p_sync_run,p_close_check=>p_close_check);
    end if;
    return;
  end if;
  if p_closure is null or p_closure is distinct from sales_work_private.latest_close(p_date) then return; end if;
  if p_result in ('closed','reclosed','already_closed') then
    if sales_work_private.ledger_fact(p_date,p_closure) is false then
      perform sales_work_private.observe(t,p_date::text,p_date,'ledger_amount',p_closure,false);
    end if;
    return;
  end if;
  if exists(select 1 from sales_work_private.payment_baselines b where b.business_date=p_date and b.expected is null)
    or sales_work_private.sync_running(p_date)
  then return; end if;
  select c.source_snapshot into closed_snapshot from public.pos_sales_business_day_closures c
    join notification_private.types nt on nt.code=t and c.closed_at>=nt.created_at where c.id=p_closure;
  expected:=sales_work_private.amounts(closed_snapshot); actual:=sales_work_private.amounts(p_snapshot);
  if expected is null or actual is null then return; end if;
  problem:=sales_work_private.ledger_fact(p_date,p_closure);
  if actual<>expected then
    if problem is false and actual[1]=expected[1] and jsonb_array_length(closed_snapshot->'payments')<=512
      and jsonb_array_length(p_snapshot->'payments')<=512
      and sales_work_private.same_payment_cause(closed_snapshot,p_snapshot) then return; end if;
    kind:='financial_drift';
    -- Only post-install closures provide a clean baseline. Conservatively pin
    -- eligibility to all economic writers since that baseline. A delayed check
    -- has no authority to reconstruct a missing audience or policy revision.
    with changes as materialized (
      select * from sales_work_private.day_changes where closure_id=p_closure
        and occurred_at>greatest(coalesce((
          select checked_at from public.pos_sales_business_day_close_checks
          where closure_id=p_closure and checked_at<transaction_timestamp()
            and result in ('verified_unchanged','metadata_changed_only')
          order by checked_at desc,id desc limit 1
        ),'-infinity'::timestamptz),coalesce((
          select max(resolved_at) from sales_work_private.incidents
          where closure_id=p_closure and type_code=t and subject_id=p_date::text and reason='financial_drift'
        ),'-infinity'::timestamptz))
      order by changed_xid limit 33
    ), first_change as (
      select * from changes order by occurred_at,changed_xid limit 1
    )
    select f.occurred_at,case when (select count(*)<=32 and bool_and(
      c.policy_revision is not distinct from f.policy_revision and c.audience=f.audience
    ) from changes c) then f.policy_revision end,f.audience
    into v_since,v_revision,v_audience from first_change f;
    if v_since is null then return; end if;
  elsif problem then
    kind:='ledger_amount';
  elsif problem is false then
    perform sales_work_private.observe(t,p_date::text,p_date,'financial_drift',p_closure,false);
  end if;
  if kind is not null then
    perform sales_work_private.observe(t,p_date::text,p_date,kind,p_closure,true,v_since,v_revision,v_audience,
      p_fence,p_sync_run,p_close_check);
  end if;
exception when others then
  raise warning 'Sales close work evidence unavailable (%)',sqlstate;
end $$;

-- Capture before the existing counted/paginated close source loader. The follow-up
-- uses the same source result and checks only the commit fence and indexed work.
create function public.sales_work_close_fence_v1(p_actor bigint,p_date date)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object('closureId',c.id::text,'snapshot',pg_current_snapshot()::text)
  from public.pos_sales_business_day_closures c
  join notification_private.types nt on nt.code='sales.business_day_close_blocked' and c.closed_at>=nt.created_at
  where notification_private.is_policy_admin(p_actor) and c.id=sales_work_private.latest_close(p_date)
    and (exists(select 1 from sales_work_private.day_changes d where d.closure_id=c.id)
      or exists(select 1 from sales_work_private.incidents s where s.type_code='sales.business_day_close_blocked'
        and s.subject_id=p_date::text and s.resolved_at is null))
$$;

create function public.sales_work_close_observe_v1(p_actor bigint,p_date date,p_close bigint,
  p_fence pg_snapshot,p_source jsonb) returns void
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
begin
  if not notification_private.is_policy_admin(p_actor) or p_fence is null
    or p_close is distinct from sales_work_private.latest_close(p_date)
    or pg_snapshot_xmax(p_fence)>pg_snapshot_xmax(pg_current_snapshot())
    or jsonb_typeof(p_source) is distinct from 'object'
    or pg_column_size(p_source)>262144
    or not pg_try_advisory_xact_lock(hashtextextended('sales.business_day_close_blocked:'||p_date,0))
    or exists(select 1 from sales_work_private.day_changes d
      where d.business_date=p_date and d.changed_xid>=pg_snapshot_xmin(p_fence)
        and not pg_visible_in_snapshot(d.changed_xid,p_fence)) then return; end if;
  -- Missing per-receipt allocation evidence cannot decide same-total attribution.
  if jsonb_typeof(p_source->'payments') is distinct from 'array' then return; end if;
  perform sales_work_private.check_close(p_date,'status_read',p_source,p_close,p_fence);
end $$;
revoke all on function public.sales_work_close_fence_v1(bigint,date),
  public.sales_work_close_observe_v1(bigint,date,bigint,pg_snapshot,jsonb) from public,anon,authenticated;
grant execute on function public.sales_work_close_fence_v1(bigint,date),
  public.sales_work_close_observe_v1(bigint,date,bigint,pg_snapshot,jsonb) to service_role;

create function sales_work_private.ledger_change_committed() returns trigger
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare t public.ledger_transactions%rowtype; v_date date; close_id bigint; problem boolean;
begin
  if tg_table_name='ledger_transactions' then
    t:=case when tg_op='DELETE' then old else new end;
    if tg_op='UPDATE' and (old.amount,old.status,old.source_key,old.business_date)
      is not distinct from (new.amount,new.status,new.source_key,new.business_date) then return null; end if;
  else
    if tg_op='UPDATE' and (old.amount,old.transaction_id) is not distinct from (new.amount,new.transaction_id) then return null; end if;
    select * into t from public.ledger_transactions
    where id=case when tg_op='DELETE' then old.transaction_id else new.transaction_id end;
  end if;
  if t.source_type is distinct from 'pos_sales_daily_payment' then return null; end if;
  v_date:=t.business_date;
  close_id:=sales_work_private.latest_close(v_date);
  if close_id is null or not exists(
    select 1 from public.pos_sales_business_day_closures c join notification_private.types nt
    on nt.code='sales.business_day_close_blocked' and c.closed_at>=nt.created_at where c.id=close_id
  ) then return null; end if;
  problem:=sales_work_private.ledger_fact(v_date,close_id);
  if problem is false and not exists(select 1 from sales_work_private.incidents where
    type_code='sales.business_day_close_blocked' and subject_id=v_date::text and reason='ledger_amount'
    and resolved_at is null) then return null; end if;
  if problem is false and exists (
    select 1 from sales_work_private.incidents s where s.type_code='sales.business_day_close_blocked'
      and s.subject_id=v_date::text and s.closure_id=close_id and s.resolved_at is null
      and exists(select 1 from sales_work_private.day_changes d where d.business_date=v_date
        and d.changed_xid>=pg_snapshot_xmin(s.checked_snapshot)
        and not pg_visible_in_snapshot(d.changed_xid,s.checked_snapshot))
  ) then return null; end if;
  perform sales_work_private.observe('sales.business_day_close_blocked',v_date::text,
    v_date,'ledger_amount',close_id,problem);
  return null;
exception when others then
  raise warning 'Sales ledger work evidence unavailable (%)',sqlstate;
  return null;
end $$;

create constraint trigger sales_work_ledger_transaction_insert after insert on public.ledger_transactions
deferrable initially deferred for each row when (new.source_type='pos_sales_daily_payment')
execute function sales_work_private.ledger_change_committed();
create constraint trigger sales_work_ledger_transaction_update after update on public.ledger_transactions
deferrable initially deferred for each row when (new.source_type='pos_sales_daily_payment' or old.source_type='pos_sales_daily_payment')
execute function sales_work_private.ledger_change_committed();
create constraint trigger sales_work_ledger_transaction_delete after delete on public.ledger_transactions
deferrable initially deferred for each row when (old.source_type='pos_sales_daily_payment')
execute function sales_work_private.ledger_change_committed();
create constraint trigger sales_work_ledger_movement after insert or update or delete on public.ledger_movements
deferrable initially deferred for each row execute function sales_work_private.ledger_change_committed();

create function public.notification_sales_push_ready_v1(p_delivery_id bigint,p_claim_token uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object('send',exists(
    select 1 from notification_private.push_deliveries d
    join notification_private.notifications n on n.id=d.notification_id and n.status='open'
    join notification_private.types t on t.code=n.type_code
    join notification_private.policies p on p.type_code=n.type_code
    join notification_private.push_subscriptions s on s.id=d.subscription_id
      and s.status='active' and s.user_id=d.user_id and s.expires_at>now()
    join notification_private.push_scopes ga on ga.code='ALL' and ga.push_enabled and ga.off_generation=d.scope_all_generation
    join notification_private.push_scopes sa on sa.code='SALES' and sa.push_enabled and sa.off_generation=d.scope_area_generation
    left join notification_private.push_devices dv on dv.device_hash=s.device_hash
    cross join lateral notification_private.actor(d.user_id) a
    where d.id=p_delivery_id and d.claim_token=p_claim_token and d.status='sending'
      and d.scope_area_code='SALES' and d.expires_at>now()+interval '5 seconds'
      and sales_work_private.is_sales_type(n.type_code)
      and dv.retired_at is null and not coalesce(dv.generation>s.device_generation and dv.user_id is distinct from s.user_id,false)
      and notification_private.can_push(t.access_roles,p.enabled,p.push_enabled,p.rules,a.id,a.role,a.part)
      and exists(select 1 from public.users u where u.id=a.id and u.username is distinct from 'pos'
        and sales_work_private.recipient_current(n.type_code,n.subject_id,n.dedupe_key,u.id,u.xmin::text))
      and n.occurred_at>now()-interval '1 hour'
      and notification_private.push_scopes_steady_since('SALES',n.occurred_at)
      and sales_work_private.push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
  ))
$$;
revoke all on function public.notification_sales_push_ready_v1(bigint,uuid) from public,anon,authenticated;
grant execute on function public.notification_sales_push_ready_v1(bigint,uuid) to service_role;

-- Keep original writer signatures, grants, validation, projection and response
-- contracts. Missing or duplicated anchors abort installation for review.
do $install$
declare change record; definition text;
begin
  for change in select * from (values
    ('public.reconcile_sales_receipt_payments_v1(jsonb)',
      $old$    if v_created + v_updated + v_deleted = v_change_count_before then$old$,
      $new$    if v_receipt.payment_status=3 and v_receipt.is_canceled is not true then
      perform sales_work_private.capture_payment(v_receipt.id,v_snapshot->'payments',v_receipt.raw_json);
    end if;
    if v_created + v_updated + v_deleted = v_change_count_before then$new$),
    ('public.sales_close_business_day_after_sync_v1(date,text,jsonb,jsonb,bigint,text,boolean,bigint)',
      $old$begin
  if p_close_method is distinct from 'manual'$old$,
      $new$declare v_sales_work_result jsonb;
begin
  if p_close_method is distinct from 'manual'$new$),
    ('public.sales_close_business_day_after_sync_v1(date,text,jsonb,jsonb,bigint,text,boolean,bigint)',
      $old$  return public.sales_close_business_day_v1(p_business_date,p_source_fingerprint,p_source_snapshot,p_rows,
    p_actor_user_id,'manual',p_manual_reclose,p_sync_run_id);$old$,
      $new$  v_sales_work_result:=public.sales_close_business_day_v1(p_business_date,p_source_fingerprint,p_source_snapshot,p_rows,
    p_actor_user_id,'manual',p_manual_reclose,p_sync_run_id);
  if (p_business_date+1)::timestamp at time zone 'Asia/Ho_Chi_Minh'<=statement_timestamp()
    and v_sales_work_result->>'status' in ('closed','reclosed','already_closed','card_settlement_locked','pending_payment') then
    perform sales_work_private.check_close(p_business_date,v_sales_work_result->>'status',p_source_snapshot,
      (v_sales_work_result->>'closureId')::bigint,p_sync_run=>p_sync_run_id);
  end if;
  return v_sales_work_result;$new$),
    ('public.sales_finalize_business_day_v1(date,bigint,uuid,timestamptz,bigint,text,jsonb,jsonb,text,jsonb)',
      $old$  return jsonb_build_object('status',v_result,'checkId',v_id,'closureId',v_closure.id,'revision',v_closure.revision,$old$,
      $new$  if p_failure is null and v_id is not null then
    if v_result='source_invalid' and v_close_result->>'status'='pending_payment' then
      perform sales_work_private.check_close(p_business_date,'pending_payment',null,null,p_sync_run=>p_sync_run_id,p_close_check=>v_id);
    elsif v_result in ('financial_drift','verified_unchanged','metadata_changed_only') then
      perform sales_work_private.check_close(p_business_date,v_result,p_source_snapshot,v_closure.id,
        p_sync_run=>p_sync_run_id,p_close_check=>v_id);
    end if;
  end if;
  return jsonb_build_object('status',v_result,'checkId',v_id,'closureId',v_closure.id,'revision',v_closure.revision,$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$  v_severity := coalesce(p_payload ->> 'severity', v_type.default_severity);$old$,
      $new$  v_severity := coalesce(p_payload ->> 'severity', v_type.default_severity);
  if sales_work_private.is_sales_type(p_type_code) and not exists(
    select 1 from sales_work_private.incidents s
    where s.type_code=p_type_code and s.subject_id=p_payload->>'subjectId'
      and s.notification_id is null and s.resolved_at is null and s.checked_xid=pg_current_xact_id_if_assigned()
      and sales_work_private.push_current(p_type_code,p_dedupe_key,s.subject_id,p_occurred_at)
  ) then return jsonb_build_object('status','obsolete'); end if;$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$    a.id, a.role, a.part)$old$,
      $new$    a.id, a.role, a.part)
    and sales_work_private.recipient_current(p_type_code,p_payload->>'subjectId',p_dedupe_key,u.id,u.xmin::text)$new$),
    ('public.notification_resolve_v1(bigint,text,text,text,jsonb)',
      $old$  update notification_private.notifications set status = 'resolved',$old$,
      $new$  if sales_work_private.is_sales_type(p_type_code) and not exists(
    select 1 from sales_work_private.incidents s where s.notification_id=p_notification_id
      and s.type_code=p_type_code and s.resolved_xid=pg_current_xact_id_if_assigned()
      and s.resolved_at is not null and p_reason='sales_fact_cleared' and p_evidence is null
      and p_dedupe_key=sales_work_private.event_key(s.type_code,s.subject_id,s.generation)
  ) then return jsonb_build_object('status','obsolete'); end if;
  update notification_private.notifications set status = 'resolved',$new$),
    ('notification_private.enqueue_push_deliveries()',
      $old$and notification_private.push_scopes_steady_since(ta.area_code, n.occurred_at)$old$,
      $new$and sales_work_private.push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
    and (not sales_work_private.is_sales_type(n.type_code) or (n.occurred_at>now()-interval '1 hour' and exists(
      select 1 from public.users u where u.id=a.id and u.username is distinct from 'pos'
        and sales_work_private.recipient_current(n.type_code,n.subject_id,n.dedupe_key,u.id,u.xmin::text))))
    and notification_private.push_scopes_steady_since(ta.area_code, n.occurred_at)$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)',
      $old$      when a.id is null then 'recipient_inactive'$old$,
      $new$      when sales_work_private.is_sales_type(g.type_code) and not exists (
        select 1 from notification_private.notifications n
        join public.users u on u.id=r.user_id and u.username is distinct from 'pos'
        where n.id=r.notification_id and n.occurred_at>now()-interval '1 hour'
          and sales_work_private.recipient_current(n.type_code,n.subject_id,n.dedupe_key,u.id,u.xmin::text)
          and notification_private.push_scopes_steady_since('SALES',n.occurred_at)
          and sales_work_private.push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
      ) then 'not_allowed'
      when a.id is null then 'recipient_inactive'$new$)
  ) entries(signature,anchor,replacement) loop
    definition:=replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,''))<>length(change.anchor) then
      raise exception 'Unexpected Sales work notification baseline: %',change.signature;
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$install$;
revoke all on all tables in schema sales_work_private from public,anon,authenticated,service_role;
revoke all on all functions in schema sales_work_private from public,anon,authenticated,service_role;
-- Existing reconciliation is SECURITY INVOKER. Only this evidence entry point
-- requires service_role access, and the reconciliation signature is unchanged.
grant usage on schema sales_work_private to service_role;
grant execute on function sales_work_private.capture_payment(bigint,jsonb,jsonb) to service_role;
