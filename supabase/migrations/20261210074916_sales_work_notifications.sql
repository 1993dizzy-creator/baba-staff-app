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

create table sales_work_private.collection_payment_evidence (
  run_id bigint not null references public.pos_sales_sync_runs(id) on delete cascade,
  receipt_id bigint not null references public.pos_sales_receipts(id) on delete cascade,
  header_tag text not null,
  source_synced_at timestamptz,
  rejected boolean not null,
  superseded_at timestamptz,
  occurred_at timestamptz not null,
  policy_revision integer,
  audience jsonb,
  primary key(run_id,receipt_id)
);
alter table sales_work_private.collection_payment_evidence enable row level security;
create index sales_work_collection_receipt_idx on sales_work_private.collection_payment_evidence(receipt_id,run_id desc)
  where rejected and superseded_at is null;

create table sales_work_private.collection_epochs (
  run_id bigint primary key references public.pos_sales_sync_runs(id) on delete cascade,
  revision integer not null,
  audience jsonb not null
);
alter table sales_work_private.collection_epochs enable row level security;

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

create function sales_work_private.payment_fact(p_receipt bigint,p_running_ok boolean default false) returns boolean
language plpgsql stable set search_path=pg_catalog as $$
declare r public.pos_sales_receipts%rowtype; expected numeric[]; actual numeric[]; rows jsonb; wrong_date boolean;
begin
  select * into r from public.pos_sales_receipts where id=p_receipt;
  if not found then return null; end if;
  if r.is_canceled is true then return false; end if;
  if r.payment_status is distinct from 3 or r.final_amount is null or r.final_amount<0
    or r.final_amount<>trunc(r.final_amount) or r.inventory_deduction_processing_paused is true
    or r.inventory_deduction_processing_error='admin_edit_failed'
    or (not p_running_ok and exists(select 1 from public.pos_sales_sync_runs where business_date=r.business_date
      and source='cukcuk' and status='running')) then return null; end if;
  if not p_running_ok and r.source='cukcuk' and r.is_modified is not true and exists(
      select 1 from sales_work_private.collection_payment_evidence e
      join public.pos_sales_sync_runs run on run.id=e.run_id and run.status='failed'
      where e.receipt_id=r.id and e.header_tag=sales_work_private.receipt_header(r) and e.rejected
        and e.superseded_at is null and e.source_synced_at is not distinct from r.synced_at
  ) then return true; end if;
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
  delta numeric[],
  primary key (business_date,changed_xid)
);
alter table sales_work_private.day_changes enable row level security;
alter table sales_work_private.incidents add column checked_xid xid8,
  add column checked_snapshot pg_snapshot, add column audience jsonb,
  add column recovery_attempted boolean not null default false, add column source_change_xid xid8,
  add column ledger_proved boolean not null default false, add column clean_source boolean not null default false;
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
  if s.ledger_proved and sales_work_private.ledger_fact(s.business_date,s.closure_id) is true then return true; end if;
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

create function sales_work_private.capture_collection_epoch() returns trigger
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare revision integer; recipients jsonb;
begin
  select p.revision into revision from notification_private.policies p
  where p.type_code='sales.payment_mismatch' and p.enabled
    and p.updated_at<=transaction_timestamp() for share nowait;
  if revision is not null then recipients:=sales_work_private.audience_for('sales.payment_mismatch'); end if;
  if recipients is not null then
    insert into sales_work_private.collection_epochs values(new.id,revision,recipients);
  end if;
  return null;
exception when others then
  raise warning 'Sales collection policy epoch unavailable (%)',sqlstate;
  return null;
end $$;
create trigger sales_work_capture_collection_epoch after insert on public.pos_sales_sync_runs
for each row when (new.status='running' and new.source='cukcuk')
execute function sales_work_private.capture_collection_epoch();

create function sales_work_private.stamp_collection(p_run bigint,p_receipt bigint,p_tag text,p_rejected boolean)
returns void language sql set search_path=pg_catalog set lock_timeout='40ms' as $$
  insert into sales_work_private.collection_payment_evidence
  select p_run,p_receipt,p_tag,r.synced_at,p_rejected,null,run.started_at,e.revision,e.audience
  from public.pos_sales_sync_runs run left join sales_work_private.collection_epochs e on e.run_id=p_run
  join public.pos_sales_receipts r on r.id=p_receipt
  where run.id=p_run and run.status='running' and run.started_at is not null and p_tag is not null
  on conflict do nothing;
$$;

-- The paging writer can retain the old raw invoice. Bind its independently
-- normalized payment snapshot to the exact retained header and running branch.
-- No expectation is derived from the rows that reconciliation just wrote.
create function sales_work_private.retained_collection_current(
  r public.pos_sales_receipts,p_rows jsonb,p_collection jsonb
) returns boolean language sql stable set search_path=pg_catalog as $$
  select coalesce(
    p_collection->>'receiptId'=r.id::text
    and (p_collection->>'updatedAt')::timestamptz=r.updated_at
    and (p_collection->>'finalAmount')::numeric=r.final_amount
    and r.source='cukcuk' and r.is_modified is not true
    and r.payment_status=3 and r.is_canceled is not true
    and exists(select 1 from public.pos_sales_sync_runs run
      where run.id=(p_collection->>'runId')::bigint and run.status='running'
        and run.source='cukcuk' and run.business_date=r.business_date
        and lower(run.branch_id::text)=lower(r.branch_id::text)
        and run.started_at>=now()-interval '15 minutes'
        and r.synced_at<=run.started_at
        and (p_collection->>'observedAt')::timestamptz between run.started_at and clock_timestamp())
    and jsonb_array_length(p_rows) between 1 and 64
    and not exists(select 1 from jsonb_array_elements(p_rows) p where
      p->>'source' is distinct from 'cukcuk' or p->>'receipt_id' is distinct from r.id::text
      or p->>'receipt_ref_id' is distinct from r.ref_id or p->>'business_date' is distinct from r.business_date::text
      or p->>'synced_at' is distinct from p_collection->>'observedAt'
    ),false)
$$;

-- Called separately after the ordinary RPC has rolled back. The error only
-- selects a candidate. Re-prove the economics from the committed receipt and
-- strongly identified native rows before accepting a witness for the running run.
create function public.sales_work_record_collection_rejection_v1(p_run bigint,p_ref text,p_rows jsonb,p_collection jsonb default null)
returns void language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare run public.pos_sales_sync_runs%rowtype; r public.pos_sales_receipts%rowtype;
  native_rows jsonb; supplied_rows jsonb; values_by_bucket numeric[]; native_final text;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 64
    or pg_column_size(p_rows)>131072 then return; end if;
  select * into run from public.pos_sales_sync_runs where id=p_run and status='running' and source='cukcuk';
  if not found or run.started_at<now()-interval '15 minutes' then return; end if;
  select * into strict r from public.pos_sales_receipts where source='cukcuk' and ref_id=p_ref
    and business_date=run.business_date and payment_status=3 and is_canceled is not true
    and is_modified is not true for share nowait;
  if r.final_amount is null or r.final_amount<0 or r.final_amount<>trunc(r.final_amount) then return; end if;
  if p_collection is not null then
    if p_collection->>'runId' is distinct from p_run::text
      or not sales_work_private.retained_collection_current(r,p_rows,p_collection) then return; end if;
  else
  if r.synced_at is null or r.synced_at<run.started_at then return; end if;
  native_final:=coalesce(r.raw_json->>'FinalAmount',r.raw_json->>'TotalAmount');
  if native_final is null or native_final !~ '^[0-9]{1,15}(\.0{1,6})?$'
    or native_final::numeric<>r.final_amount then return; end if;
  native_rows:=coalesce(r.raw_json->'SAInvoicePayments',r.raw_json->'saInvoicePayments',
    r.raw_json->'Payments',r.raw_json->'payments');
  select jsonb_agg(value->'raw_json' order by ordinal) into supplied_rows
  from jsonb_array_elements(p_rows) with ordinality as x(value,ordinal);
  if native_rows is distinct from supplied_rows or exists(select 1 from jsonb_each(r.raw_json) f
    where key in ('SAInvoicePayments','saInvoicePayments','Payments','payments') and value<>native_rows)
  then return; end if;
  end if;
  if exists(
    select 1 from jsonb_array_elements(p_rows) x
    cross join lateral (select coalesce(x#>>'{raw_json,Amount}',x#>>'{raw_json,amount}') raw_amount) a
    where x->>'receipt_ref_id' is distinct from p_ref or x->>'source' is distinct from 'cukcuk'
      or (p_collection is null and (x->>'synced_at')::timestamptz is distinct from r.synced_at)
      or case when a.raw_amount ~ '^[0-9]{1,15}(\.0{1,6})?$'
        then a.raw_amount::numeric is distinct from (x->>'amount')::numeric else true end
      or (x#>>'{raw_json,Amount}' is not null and x#>>'{raw_json,amount}' is not null
        and x#>>'{raw_json,Amount}' is distinct from x#>>'{raw_json,amount}')
  ) then return; end if;
  -- Restrict rejection evidence to explicit, unique provider identities. The
  -- original reconciler continues handling its broader legacy identity contract.
  if exists(
    with incoming as (
      select lower(btrim(coalesce(x#>>'{raw_json,SAInvoicePaymentID}',x#>>'{raw_json,SAInvoicePaymentId}',
        x#>>'{raw_json,saInvoicePaymentID}',x#>>'{raw_json,saInvoicePaymentId}'))) id,
        coalesce((x->>'payment_type')::integer,-1) method,
        coalesce(x->>'payment_name','') name,coalesce(x->>'card_name','') card
      from jsonb_array_elements(p_rows) x
    ), existing as (
      select source,lower(btrim(coalesce(raw_json->>'SAInvoicePaymentID',raw_json->>'SAInvoicePaymentId',
        raw_json->>'saInvoicePaymentID',raw_json->>'saInvoicePaymentId'))) id
      from public.pos_sales_receipt_payments where receipt_id=r.id limit 65
    )
    select 1 from incoming group by id having id is null or id='' or count(*)>1
    union all select 1 from incoming group by method,name,card having count(*)>1
    union all select 1 from existing where source is distinct from 'cukcuk' or id is null or id=''
    union all select 1 from existing group by id having count(*)>1
    union all select 1 from existing having count(*)>64
  ) then return; end if;
  values_by_bucket:=sales_work_private.payment_buckets(p_rows);
  if values_by_bucket is null or values_by_bucket[1]=r.final_amount then return; end if;
  perform sales_work_private.stamp_collection(p_run,r.id,sales_work_private.receipt_header(r),true);
exception when others then
  raise warning 'Sales collection rejection evidence unavailable (%)',sqlstate;
end $$;
revoke all on function public.sales_work_record_collection_rejection_v1(bigint,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.sales_work_record_collection_rejection_v1(bigint,text,jsonb,jsonb) to service_role;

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
    if s.reason='financial_drift' and p_reason='ledger_amount' then
      update sales_work_private.incidents set ledger_proved=true where generation=s.generation returning * into s;
    else
      update sales_work_private.incidents set checked_xid=pg_current_xact_id(),
        checked_snapshot=coalesce(p_snapshot,pg_current_snapshot()),closure_id=p_closure,reason=p_reason,
        source_change_xid=proof,ledger_proved=ledger_proved or p_reason='ledger_amount'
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
    policy_revision,checked_xid,checked_snapshot,audience,close_sync_run_id,close_check_id,source_change_xid,ledger_proved)
  values(p_type,p_subject,p_date,coalesce(p_since,transaction_timestamp()),p_reason,p_closure,
    case when policy.enabled and policy.updated_at<=coalesce(p_since,transaction_timestamp())
      and recipients is not null and (p_since is null or p_revision=policy.revision) then policy.revision end,
    pg_current_xact_id(),coalesce(p_snapshot,pg_current_snapshot()),recipients,p_sync_run,p_close_check,proof,p_reason='ledger_amount')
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

create function sales_work_private.capture_payment(p_receipt bigint,p_snapshot jsonb,p_native jsonb,p_collection jsonb) returns void
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare v_expected numeric[]; native_rows jsonb; supplied_rows jsonb; r public.pos_sales_receipts%rowtype;
  tag text; cleared boolean:=false;
begin
  select r0.* into r from public.pos_sales_receipts r0 where r0.id=p_receipt
    and r0.raw_json=p_native and r0.source='cukcuk' and r0.is_modified is not true
    and r0.payment_status=3 and r0.is_canceled is not true;
  if not found then return; end if;
  tag:=sales_work_private.receipt_header(r);
  if p_collection is not null and sales_work_private.retained_collection_current(r,p_snapshot,p_collection) then
    v_expected:=sales_work_private.payment_buckets(p_snapshot);
  elsif jsonb_array_length(p_snapshot)<=64 then
    native_rows:=coalesce(p_native->'SAInvoicePayments',p_native->'saInvoicePayments',p_native->'Payments',p_native->'payments');
    select coalesce(jsonb_agg(value->'raw_json' order by ordinal),'[]'::jsonb) into supplied_rows
    from jsonb_array_elements(p_snapshot) with ordinality as x(value,ordinal);
    if native_rows=supplied_rows and not exists(
      select 1 from jsonb_each(p_native) f
      where key in ('SAInvoicePayments','saInvoicePayments','Payments','payments') and value<>native_rows
    ) then v_expected:=sales_work_private.payment_buckets(p_snapshot); end if;
  end if;
  if v_expected is not null then
    update sales_work_private.collection_payment_evidence set superseded_at=clock_timestamp()
    where receipt_id=p_receipt and rejected and superseded_at is null
      and occurred_at<=coalesce((p_snapshot#>>'{0,synced_at}')::timestamptz,r.synced_at);
    cleared:=found;
  end if;
  if exists(select 1 from sales_work_private.payment_baselines b where b.receipt_id=p_receipt
    and b.business_date=r.business_date and b.header_tag=tag and b.expected is not distinct from v_expected) and not cleared
  then return; end if;
  insert into sales_work_private.payment_baselines(receipt_id,business_date,expected,header_tag)
  values (p_receipt,r.business_date,v_expected,tag)
  on conflict(receipt_id) do update set expected=excluded.expected,business_date=excluded.business_date,
    header_tag=excluded.header_tag;
  if v_expected is not null then
    perform sales_work_private.resolve_pending_if_clear(r.business_date);
    perform sales_work_private.queue_payment(p_receipt,r.business_date,true);
  end if;
exception when others then
  raise warning 'Sales reconciliation evidence unavailable (%)',sqlstate;
end $$;

create function sales_work_private.add_amounts(a numeric[],b numeric[],p_sign integer default 1)
returns numeric[] language sql immutable strict set search_path=pg_catalog as $$
  select array[a[1]+b[1]*p_sign,a[2]+b[2]*p_sign,a[3]+b[3]*p_sign,a[4]+b[4]*p_sign,a[5]+b[5]*p_sign]
$$;

create function sales_work_private.mark_day(p_date date,p_delta numeric[]) returns void
language plpgsql set search_path=pg_catalog as $$
declare v_close bigint; revision integer; audience jsonb;
begin
  v_close:=sales_work_private.latest_close(p_date);
  if v_close is null then return; end if;
  update sales_work_private.day_changes set delta=sales_work_private.add_amounts(delta,p_delta)
  where business_date=p_date and changed_xid=pg_current_xact_id_if_assigned();
  if found then return; end if;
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
    (p_date,pg_current_xact_id(),v_close,transaction_timestamp(),revision,audience,p_delta);
end
$$;

create function sales_work_private.receipt_amounts(r public.pos_sales_receipts) returns numeric[]
language sql stable set search_path=pg_catalog as $$
  select case when r.payment_status is distinct from 3 or r.is_canceled is true then array[0,0,0,0,0]::numeric[]
    when r.final_amount is not null and v is not null and not wrong_date
      then array[r.final_amount,v[2],v[3],v[4],v[5]]
    end
  from (
    select sales_work_private.payment_buckets(coalesce(jsonb_agg(jsonb_build_object(
      'amount',p.amount,'payment_type',p.payment_type,'payment_name',p.payment_name,'card_name',p.card_name)),'[]')) v,
      coalesce(bool_or(p.business_date is distinct from r.business_date),false) wrong_date
    from (select * from public.pos_sales_receipt_payments where receipt_id=r.id limit 65) p
  ) current
$$;

create function sales_work_private.receipt_change() returns trigger
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare r public.pos_sales_receipts%rowtype; amount_delta numeric[];
  zero constant numeric[]:=array[0,0,0,0,0]::numeric[];
begin
  r:=case when tg_op='DELETE' then old else new end;
  if tg_op='UPDATE' and
    (old.business_date,old.payment_status,old.is_canceled,old.final_amount,old.revision,old.is_modified,
      old.raw_json->'SAInvoicePayments',old.raw_json->'saInvoicePayments',old.raw_json->'Payments',old.raw_json->'payments')
    is not distinct from
    (new.business_date,new.payment_status,new.is_canceled,new.final_amount,new.revision,new.is_modified,
      new.raw_json->'SAInvoicePayments',new.raw_json->'saInvoicePayments',new.raw_json->'Payments',new.raw_json->'payments')
    then return null; end if;
  if tg_op='UPDATE' and old.business_date is not distinct from new.business_date
    and (old.payment_status=3 and old.is_canceled is not true) is not distinct from
      (new.payment_status=3 and new.is_canceled is not true) then
    amount_delta:=case when r.payment_status=3 and r.is_canceled is not true then
      array[new.final_amount-old.final_amount,0,0,0,0] else zero end;
    if amount_delta[1] is null then amount_delta:=null; end if;
    perform sales_work_private.mark_day(r.business_date,amount_delta);
  else
    if tg_op<>'INSERT' and sales_work_private.latest_close(old.business_date) is not null then
      -- On receipt deletion, cascading payment deletes may already have run.
      -- Without the former paid allocation the historical proof stays unknown.
      perform sales_work_private.mark_day(old.business_date,sales_work_private.add_amounts(zero,
        case when tg_op='DELETE' and old.payment_status=3 and old.is_canceled is not true
          then null else sales_work_private.receipt_amounts(old) end,-1));
    end if;
    if tg_op<>'DELETE' and sales_work_private.latest_close(new.business_date) is not null then
      perform sales_work_private.mark_day(new.business_date,sales_work_private.receipt_amounts(new));
    end if;
  end if;
  if tg_op<>'DELETE' and r.payment_status=3 and r.is_canceled is not true then
    insert into sales_work_private.payment_baselines(receipt_id,business_date,expected)
      values (r.id,r.business_date,null)
    on conflict(receipt_id) do update set business_date=excluded.business_date,expected=null,header_tag=null;
  elsif tg_op='UPDATE' then
    delete from sales_work_private.payment_baselines where receipt_id=r.id;
  end if;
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

create function sales_work_private.movement_amounts(p public.pos_sales_receipt_payments) returns numeric[]
language sql stable set search_path=pg_catalog as $$
  select case when r.payment_status is distinct from 3 or r.is_canceled is true then array[0,0,0,0,0]::numeric[]
    when r.business_date=p.business_date and bucket is not null and p.amount is not null and p.amount>=0 then
      array[0,case when bucket='cash' then p.amount else 0 end,
        case when bucket='transfer' then p.amount else 0 end,case when bucket='card' then p.amount else 0 end,
        case when bucket='other' then p.amount else 0 end]
    end
  from public.pos_sales_receipts r
  cross join lateral (select pos_sales_close_private.payment_bucket(p.payment_type,p.payment_name,p.card_name) bucket) b
  where r.id=p.receipt_id
$$;

create function sales_work_private.payment_changed() returns trigger
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare zero constant numeric[]:=array[0,0,0,0,0]::numeric[];
begin
  if tg_op='UPDATE' and
    (old.receipt_id,old.business_date,old.amount,pos_sales_close_private.payment_bucket(old.payment_type,old.payment_name,old.card_name))
    is not distinct from
    (new.receipt_id,new.business_date,new.amount,pos_sales_close_private.payment_bucket(new.payment_type,new.payment_name,new.card_name))
    then return null; end if;
  if tg_op<>'INSERT' and sales_work_private.latest_close(old.business_date) is not null then
    perform sales_work_private.mark_day(old.business_date,
      sales_work_private.add_amounts(zero,sales_work_private.movement_amounts(old),-1));
  end if;
  if tg_op<>'DELETE' and sales_work_private.latest_close(new.business_date) is not null then
    perform sales_work_private.mark_day(new.business_date,sales_work_private.movement_amounts(new));
  end if;
  return null;
exception when others then
  raise warning 'Sales payment change evidence unavailable (%)',sqlstate;
  return null;
end $$;

create function sales_work_private.check_payment(p_receipt bigint,p_date date,p_allow_new boolean default true) returns void
language plpgsql set search_path=pg_catalog set lock_timeout='40ms' as $$
declare run_id bigint; known sales_work_private.collection_payment_evidence%rowtype; tag text;
begin
  if sales_work_private.sync_running(p_date) then
    if p_allow_new and sales_work_private.payment_fact(p_receipt,true) is true then
      select case when count(*)=1 then min(id) end into run_id from (
        select id from public.pos_sales_sync_runs where business_date=p_date and source='cukcuk' and status='running' limit 2
      ) running;
      if run_id is not null then
        select sales_work_private.receipt_header(r) into tag from public.pos_sales_receipts r where id=p_receipt;
        perform sales_work_private.stamp_collection(run_id,p_receipt,tag,false);
      end if;
    end if;
    return;
  end if;
  select e.* into known from sales_work_private.collection_payment_evidence e
  join public.pos_sales_receipts r on r.id=e.receipt_id and e.header_tag=sales_work_private.receipt_header(r)
    and e.source_synced_at is not distinct from r.synced_at
  join public.pos_sales_sync_runs run on run.id=e.run_id
    and (e.rejected and run.status='failed' or not e.rejected and run.status='success' and run.source_complete is true)
  where e.receipt_id=p_receipt and e.superseded_at is null and not exists (
    select 1 from sales_work_private.incidents s where s.type_code='sales.payment_mismatch'
      and s.subject_id=p_receipt::text and s.resolved_at>=e.occurred_at
  ) order by e.run_id limit 1;
  if not p_allow_new and known.run_id is null and not exists(
    select 1 from sales_work_private.incidents where type_code='sales.payment_mismatch'
      and subject_id=p_receipt::text and resolved_at is null
  ) then return; end if;
  perform sales_work_private.observe('sales.payment_mismatch',p_receipt::text,p_date,'payment',null,
    sales_work_private.payment_fact(p_receipt),known.occurred_at,known.policy_revision,known.audience,
    p_sync_run=>known.run_id);
exception when others then
  raise warning 'Sales payment work check unavailable (%)',sqlstate;
end $$;

create table sales_work_private.payment_checks (
  writer xid8 not null,
  receipt_id bigint not null,
  business_date date not null,
  allow_new boolean not null,
  primary key(writer,receipt_id)
);
alter table sales_work_private.payment_checks enable row level security;

create function sales_work_private.queue_payment(p_receipt bigint,p_date date,p_authoritative boolean default false)
returns void language plpgsql set search_path=pg_catalog set lock_timeout='40ms' as $$
begin
  if p_receipt is null or p_date is null then return; end if;
  if p_authoritative then
    update sales_work_private.payment_checks set allow_new=true
    where writer=pg_current_xact_id_if_assigned() and receipt_id=p_receipt;
    if found then return; end if;
  elsif exists(select 1 from sales_work_private.payment_checks
    where writer=pg_current_xact_id_if_assigned() and receipt_id=p_receipt) then return;
  elsif not exists(select 1 from sales_work_private.payment_baselines where receipt_id=p_receipt and expected is not null)
    and not exists(select 1 from sales_work_private.incidents where type_code='sales.payment_mismatch'
      and subject_id=p_receipt::text and resolved_at is null) then return;
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('sales.payment_mismatch:'||p_receipt,0)) then return; end if;
  insert into sales_work_private.payment_checks values(pg_current_xact_id(),p_receipt,p_date,
    p_authoritative or sales_work_private.payment_fact(p_receipt,true) is false);
exception when others then
  raise warning 'Sales payment precursor unavailable (%)',sqlstate;
end $$;

create function sales_work_private.payment_before() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='UPDATE' and
    (old.receipt_id,old.business_date,old.amount,pos_sales_close_private.payment_bucket(old.payment_type,old.payment_name,old.card_name))
    is not distinct from
    (new.receipt_id,new.business_date,new.amount,pos_sales_close_private.payment_bucket(new.payment_type,new.payment_name,new.card_name))
    then return new; end if;
  if tg_op<>'INSERT' then perform sales_work_private.queue_payment(old.receipt_id,old.business_date); end if;
  if tg_op='INSERT' or (tg_op='UPDATE' and old.receipt_id is distinct from new.receipt_id) then
    perform sales_work_private.queue_payment(new.receipt_id,new.business_date);
  end if;
  return case when tg_op='DELETE' then old else new end;
end $$;

create function sales_work_private.payment_committed() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare allowed boolean;
begin
  delete from sales_work_private.payment_checks where writer=new.writer and receipt_id=new.receipt_id
  returning allow_new into allowed;
  if found then perform sales_work_private.check_payment(new.receipt_id,new.business_date,allowed); end if;
  return null;
end $$;

create trigger sales_work_receipt_change after insert or delete or
  update of business_date,payment_status,is_canceled,final_amount,revision,is_modified,raw_json on public.pos_sales_receipts
for each row execute function sales_work_private.receipt_change();
create trigger sales_work_payment_change after insert or update or delete on public.pos_sales_receipt_payments
for each row execute function sales_work_private.payment_changed();
create trigger sales_work_payment_before before insert or update or delete on public.pos_sales_receipt_payments
for each row execute function sales_work_private.payment_before();
create constraint trigger sales_work_payment_committed after insert on sales_work_private.payment_checks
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
  if new.status='success' and new.source_complete is true then
    perform sales_work_private.resolve_pending_if_clear(new.business_date);
  end if;
  for work in select receipt_id from sales_work_private.collection_payment_evidence
    where run_id=new.id and rejected=(new.status='failed') order by receipt_id limit 8
  loop
    perform sales_work_private.check_payment(work.receipt_id,new.business_date,false);
  end loop;
  if new.status<>'success' or new.source_complete is not true then return null; end if;
  for work in select subject_id from sales_work_private.incidents
    where type_code='sales.payment_mismatch' and business_date=new.business_date and resolved_at is null
    order by subject_id limit 8
  loop
    perform sales_work_private.check_payment(work.subject_id::bigint,new.business_date,false);
  end loop;
  return null;
exception when others then
  raise warning 'Sales sync work recovery unavailable (%)',sqlstate;
  return null;
end $$;
create trigger sales_work_sync_completed after update of status on public.pos_sales_sync_runs
for each row when (old.status='running' and new.source='cukcuk' and
  (new.status='failed' or new.status='success' and new.source_complete is true and new.error_message is null))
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
    select coalesce(c.receipt_id,a.receipt_id) receipt_id,c.buckets before,a.buckets after,
      (c.receipt_id is not null and c.buckets is null) or (a.receipt_id is not null and a.buckets is null) invalid
    from (select * from allocations where not live) c
    full join (select * from allocations where live) a using(receipt_id)
    where c.buckets is distinct from a.buckets or c.buckets is null or a.buckets is null
  )
  select case when bool_or(same_cause is false) then false
    when count(*)=0 or bool_or(same_cause is null) then null else true end
  from (
    select case
      when changed.invalid then null
      when (changed.before is null or changed.after is null) and b.receipt_id is not null
        and b.expected is null then null
      when changed.before[1] is distinct from changed.after[1] then false
      when coalesce(changed.before=b.expected and changed.after[1]=b.expected[1] and fact.value is true,false)
        then true
      when b.receipt_id is not null and fact.value is null then null
      else false end same_cause
    from changed left join sales_work_private.payment_baselines b using(receipt_id)
    cross join lateral (select sales_work_private.payment_fact(changed.receipt_id) value) fact
  ) causes
$$;

-- Use the validated source already available to the close writer. A stale check
-- or a supplied error string cannot create an occurrence.
create function sales_work_private.clear_financial(p_date date,p_close bigint,p_clean boolean,p_ledger boolean)
returns void language plpgsql set search_path=pg_catalog as $$
declare s sales_work_private.incidents%rowtype;
begin
  select * into s from sales_work_private.incidents where type_code='sales.business_day_close_blocked'
    and subject_id=p_date::text and closure_id=p_close and reason='financial_drift' and resolved_at is null;
  if not found then return; end if;
  update sales_work_private.incidents set clean_source=p_clean where generation=s.generation;
  if s.ledger_proved and p_ledger is true then
    update sales_work_private.incidents set reason='ledger_amount',source_change_xid=null where generation=s.generation;
  elsif not s.ledger_proved or p_ledger is false then
    perform sales_work_private.observe(s.type_code,p_date::text,p_date,'financial_drift',p_close,false);
  end if;
end $$;

create function sales_work_private.check_close(p_date date,p_result text,p_snapshot jsonb,p_closure bigint,
  p_fence pg_snapshot default null,p_sync_run bigint default null,p_close_check bigint default null)
returns void language plpgsql set search_path=pg_catalog set lock_timeout='40ms' as $$
declare closed_snapshot jsonb; actual numeric[]; expected numeric[]; problem boolean; same_cause boolean;
  kind text; t constant text:='sales.business_day_close_blocked';
  v_since timestamptz; v_revision integer; v_audience jsonb; v_delta numeric[];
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
  if not pg_try_advisory_xact_lock(hashtextextended(t||':'||p_date,0)) then return; end if;
  if p_result in ('closed','reclosed','already_closed') then
    if sales_work_private.ledger_fact(p_date,p_closure) is false then
      perform sales_work_private.observe(t,p_date::text,p_date,'ledger_amount',p_closure,false);
    end if;
    return;
  end if;
  if sales_work_private.sync_running(p_date) then return; end if;
  select c.source_snapshot into closed_snapshot from public.pos_sales_business_day_closures c where c.id=p_closure;
  expected:=sales_work_private.amounts(closed_snapshot); actual:=sales_work_private.amounts(p_snapshot);
  if expected is null or actual is null then return; end if;
  problem:=sales_work_private.ledger_fact(p_date,p_closure);
  if actual<>expected then
    if actual[1]=expected[1] then
      if jsonb_typeof(closed_snapshot->'payments') is distinct from 'array'
        or jsonb_typeof(p_snapshot->'payments') is distinct from 'array'
        or jsonb_array_length(closed_snapshot->'payments')>512 or jsonb_array_length(p_snapshot->'payments')>512 then return; end if;
      same_cause:=sales_work_private.same_payment_cause(closed_snapshot,p_snapshot);
      if same_cause is null then return; end if;
      if same_cause then
        perform sales_work_private.clear_financial(p_date,p_closure,false,problem);
        return;
      end if;
    end if;
    kind:='financial_drift';
    -- For historical closures the committed deltas must explain the entire
    -- variance from the closed amounts. A preexisting variance stays unknown.
    -- A delayed check never reconstructs missing policy or audience.
    with changes as materialized (
      select * from sales_work_private.day_changes where closure_id=p_closure
        and occurred_at>greatest(coalesce((
          select checked_at from public.pos_sales_business_day_close_checks
          where closure_id=p_closure and checked_at<transaction_timestamp()
            and result in ('verified_unchanged','metadata_changed_only')
          order by checked_at desc,id desc limit 1
        ),'-infinity'::timestamptz),coalesce((
          select max(resolved_at) from sales_work_private.incidents
          where closure_id=p_closure and type_code=t and subject_id=p_date::text and clean_source and resolved_at is not null
        ),'-infinity'::timestamptz))
      order by changed_xid limit 33
    ), first_change as (
      select * from changes order by occurred_at,changed_xid limit 1
    )
    select f.occurred_at,case when (select count(*)<=32 and bool_and(
      c.policy_revision is not distinct from f.policy_revision and c.audience=f.audience
    ) from changes c) then f.policy_revision end,f.audience,
      (select case when count(*)<=32 and count(c.delta)=count(*) then
        array[sum(c.delta[1]),sum(c.delta[2]),sum(c.delta[3]),sum(c.delta[4]),sum(c.delta[5])] end from changes c)
    into v_since,v_revision,v_audience,v_delta from first_change f;
    if v_since is null then return; end if;
    if sales_work_private.add_amounts(actual,v_delta,-1) is distinct from expected then return; end if;
  else
    perform sales_work_private.clear_financial(p_date,p_closure,true,problem);
    if problem is false then
      perform sales_work_private.observe(t,p_date::text,p_date,'ledger_amount',p_closure,false);
      return;
    end if;
    -- A view may confirm a ledger incident but cannot date an otherwise
    -- unobserved projection variance. The ledger writer supplies onset proof.
    if problem is not true or not exists(select 1 from sales_work_private.incidents where type_code=t and subject_id=p_date::text
      and reason='ledger_amount' and resolved_at is null) then return; end if;
    kind:='ledger_amount';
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

create table sales_work_private.ledger_checks (
  writer xid8 not null,
  business_date date not null,
  closure_id bigint not null,
  prior_problem boolean,
  primary key(writer,business_date)
);
alter table sales_work_private.ledger_checks enable row level security;

create function sales_work_private.mark_ledger(p_date date) returns void
language plpgsql set search_path=pg_catalog set lock_timeout='40ms' as $$
declare close_id bigint;
begin
  if exists(select 1 from sales_work_private.ledger_checks where writer=pg_current_xact_id_if_assigned()
    and business_date=p_date) then return; end if;
  close_id:=sales_work_private.latest_close(p_date);
  if close_id is null or not pg_try_advisory_xact_lock(hashtextextended(
    'sales.business_day_close_blocked:'||p_date,0)) then return; end if;
  insert into sales_work_private.ledger_checks values
    (pg_current_xact_id(),p_date,close_id,sales_work_private.ledger_fact(p_date,close_id));
exception when others then
  raise warning 'Sales ledger precursor unavailable (%)',sqlstate;
end $$;

create function sales_work_private.ledger_change_committed() returns trigger
language plpgsql security definer set search_path=pg_catalog set lock_timeout='40ms' as $$
declare v_date date:=new.business_date; close_id bigint:=new.closure_id; problem boolean;
  existing sales_work_private.incidents%rowtype;
begin
  delete from sales_work_private.ledger_checks where writer=new.writer and business_date=v_date;
  if close_id is distinct from sales_work_private.latest_close(v_date) then return null; end if;
  select * into existing from sales_work_private.incidents where
    type_code='sales.business_day_close_blocked' and subject_id=v_date::text and resolved_at is null;
  problem:=sales_work_private.ledger_fact(v_date,close_id);
  if problem is true and new.prior_problem is not false then return null; end if;
  if problem is false and existing.reason='financial_drift' then
    update sales_work_private.incidents set ledger_proved=false where generation=existing.generation;
    return null;
  end if;
  if problem is false and (existing.reason is distinct from 'ledger_amount' or exists(
    select 1 from sales_work_private.day_changes d where d.business_date=v_date
      and d.changed_xid>=pg_snapshot_xmin(existing.checked_snapshot)
      and not pg_visible_in_snapshot(d.changed_xid,existing.checked_snapshot)
  )) then return null; end if;
  perform sales_work_private.observe('sales.business_day_close_blocked',v_date::text,
    v_date,'ledger_amount',close_id,problem);
  return null;
exception when others then
  raise warning 'Sales ledger work evidence unavailable (%)',sqlstate;
  return null;
end $$;

create constraint trigger sales_work_ledger_commit after insert on sales_work_private.ledger_checks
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
    ('pos_sales_close_private.transaction_guard()',
      $old$    perform pos_sales_close_private.assert_projection_allowed(old.business_date);$old$,
      $new$    perform pos_sales_close_private.assert_projection_allowed(old.business_date);
    if tg_op='DELETE' or (old.amount,old.status,old.source_key,old.business_date,old.source_type)
      is distinct from (new.amount,new.status,new.source_key,new.business_date,new.source_type) then
      perform sales_work_private.mark_ledger(old.business_date);
    end if;$new$),
    ('pos_sales_close_private.transaction_guard()',
      $old$    perform pos_sales_close_private.assert_projection_allowed(new.business_date);$old$,
      $new$    perform pos_sales_close_private.assert_projection_allowed(new.business_date);
    if tg_op='INSERT' or (old.amount,old.status,old.source_key,old.business_date,old.source_type)
      is distinct from (new.amount,new.status,new.source_key,new.business_date,new.source_type) then
      perform sales_work_private.mark_ledger(new.business_date);
    end if;$new$),
    ('pos_sales_close_private.movement_guard()',
      $old$    select business_date into v_date from public.ledger_transactions where id = v_id and source_type = 'pos_sales_daily_payment';
    if found then perform pos_sales_close_private.assert_projection_allowed(v_date); end if;
  end if;
  if tg_op <> 'DELETE' then$old$,
      $new$    select business_date into v_date from public.ledger_transactions where id = v_id and source_type = 'pos_sales_daily_payment';
    if found then
      perform pos_sales_close_private.assert_projection_allowed(v_date);
      if tg_op='DELETE' or (old.amount,old.transaction_id) is distinct from (new.amount,new.transaction_id) then
        perform sales_work_private.mark_ledger(v_date);
      end if;
    end if;
  end if;
  if tg_op <> 'DELETE' then$new$),
    ('pos_sales_close_private.movement_guard()',
      $old$    if found then perform pos_sales_close_private.assert_projection_allowed(v_date); end if;
  end if;
  return case$old$,
      $new$    if found then
      perform pos_sales_close_private.assert_projection_allowed(v_date);
      if tg_op='INSERT' or (old.amount,old.transaction_id) is distinct from (new.amount,new.transaction_id) then
        perform sales_work_private.mark_ledger(v_date);
      end if;
    end if;
  end if;
  return case$new$),
    ('public.reconcile_sales_receipt_payments_v1(jsonb)',
      $old$    if v_created + v_updated + v_deleted = v_change_count_before then$old$,
      $new$    if v_receipt.payment_status=3 and v_receipt.is_canceled is not true then
      perform sales_work_private.capture_payment(v_receipt.id,v_snapshot->'payments',v_receipt.raw_json,v_snapshot->'collection');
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
grant execute on function sales_work_private.capture_payment(bigint,jsonb,jsonb,jsonb) to service_role;
