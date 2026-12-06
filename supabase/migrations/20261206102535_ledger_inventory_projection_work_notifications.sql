begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

insert into notification_private.types(code, domain, access_roles, default_severity)
values ('ledger.inventory_projection_failed','ledger',array['owner','master'],'warning');
insert into notification_private.policies(type_code,enabled,in_app_enabled,push_enabled,rules)
values ('ledger.inventory_projection_failed',false,true,false,
  '{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb);
insert into notification_private.type_push_areas(type_code,area_code,requires_occurred_at)
values ('ledger.inventory_projection_failed','LEDGER',true);

-- Only post-install transitions can create a generation. No source or policy backfill.
create table notification_private.inventory_projection_occurrences (
  source_id bigint primary key,
  generation uuid not null,
  occurred_at timestamptz not null,
  context jsonb not null,
  active boolean not null,
  notification_id bigint references notification_private.notifications(id),
  completed boolean not null default false
);
alter table notification_private.inventory_projection_occurrences enable row level security;
revoke all on notification_private.inventory_projection_occurrences from public,anon,authenticated,service_role;

-- A compact per-source witness survives a failed write to the delivery-facing state.
-- It is recorded by the business transaction, never reconstructed from current policy.
create table notification_private.inventory_projection_witnesses (
  source_id bigint primary key,
  audit_id bigint not null,
  generation uuid not null,
  occurred_at timestamptz not null,
  context jsonb not null,
  active boolean not null
);
alter table notification_private.inventory_projection_witnesses enable row level security;
revoke all on notification_private.inventory_projection_witnesses from public,anon,authenticated,service_role;

-- The committed source and current accounting evidence outrank cached projection status.
-- Use the same direct family invariant, quantity, latest unit price and billed amount as the projector.
create function notification_private.inventory_projection_work(p_root bigint)
returns table(state text, focus_id bigint, focus_date date, failure_audit_id bigint) language plpgsql stable
set search_path = pg_catalog, public as $$
declare
  r public.inventory_logs%rowtype;
  c public.ledger_candidates%rowtype;
  t public.ledger_transactions%rowtype;
  s public.ledger_inventory_projection_status%rowtype;
  quantity numeric;
  price numeric;
  amount numeric;
  family bigint[];
  ambiguous boolean;
  billed jsonb;
  matches_source boolean;
  matches_transaction boolean;
  failed_snapshot jsonb;
  source_economics jsonb;
  candidate_economics jsonb;
begin
  select * into r from public.inventory_logs where id=p_root;
  focus_id := p_root;
  focus_date := r.business_date;
  state := 'unknown';
  if r.id is null or r.business_date is null or r.correction_of_inventory_log_id is not null then
    return next; return;
  end if;
  if r.reason is distinct from 'purchase' then state := 'clear'; return next; return; end if;
  if r.change_quantity is null or r.change_quantity <= 0 then
    state := 'review'; return next; return;
  end if;

  select array_agg(l.id order by l.id), r.change_quantity::numeric+coalesce(sum(l.change_quantity::numeric),0),
    bool_or(l.item_id is distinct from r.item_id or l.reason is distinct from 'purchase'
      or l.unit is distinct from r.unit or l.change_quantity is null or l.new_purchase_price is null
      or exists(select 1 from public.inventory_logs nested where nested.correction_of_inventory_log_id=l.id))
    into family,quantity,ambiguous
    from (select * from public.inventory_logs where correction_of_inventory_log_id=p_root order by id limit 129) l;
  if cardinality(family)>128 then return next; return; end if;
  if ambiguous or quantity<0 or quantity::text in ('NaN','Infinity','-Infinity') then
    state := 'review'; return next; return;
  end if;
  price := r.new_purchase_price;
  if cardinality(family)>0 then
    select l.new_purchase_price,l.new_supplier,l.purchase_supplier_partner_id
      into price,r.new_supplier,r.purchase_supplier_partner_id
      from public.inventory_logs l where l.id=family[cardinality(family)];
  end if;
  if price is null or price<=0 or price::text in ('NaN','Infinity','-Infinity') then
    state := 'review'; return next; return;
  end if;
  billed := inventory_ledger_private.purchase_billed_amount_v1(p_root,null);
  amount := case when quantity>0 and billed->>'mode'='manual' then (billed->>'amount')::numeric else round(quantity*price,3) end;

  select * into c from public.ledger_candidates where source_type='inventory_purchase_log'
    and source_key='inventory-log:'||p_root order by id desc limit 1;
  if c.id is not null and c.status='confirmed' then
    select * into t from public.ledger_transactions where id=c.resolved_transaction_id;
  end if;
  -- Audit identity orders actual transitions under the existing family source lock.
  -- updated_at may predate another committed attempt when transactions overlap.
  select p.* into s from public.ledger_inventory_projection_status p
    left join lateral (
      select a.id from public.ledger_audit_logs a
      where a.entity_type='inventory_log' and a.entity_id=p.inventory_log_id
        and a.action='inventory_source_projected' and a.after_snapshot->>'status'=p.status
        and a.after_snapshot->>'code'=p.code
      order by a.id desc limit 1
    ) evidence on true
    where p.inventory_log_id=any(array_prepend(p_root,coalesce(family,'{}'::bigint[])))
    order by evidence.id desc nulls last,p.inventory_log_id desc limit 1;
  if s.status='failed' and s.source_fingerprint is not null then
    select a.after_snapshot->'sourceSnapshot',a.id into failed_snapshot,failure_audit_id from public.ledger_audit_logs a
      where a.entity_type='inventory_log' and a.entity_id=s.inventory_log_id
        and a.action='inventory_source_projected' and a.after_snapshot->>'status'='failed'
        and a.after_snapshot->>'sourceFingerprint'=s.source_fingerprint and a.after_snapshot->>'code'=s.code
      order by a.id desc limit 1;
  end if;
  -- Use only the economic keys of the projector snapshot, including its immutable
  -- timestamp convention. The existing economics function strips display fields.
  source_economics := inventory_ledger_private.economics(jsonb_build_object(
    'inventory_log_id',p_root,'item_id',r.item_id,
    'change_quantity',quantity,'purchase_price',price,'purchase_amount',amount,
    'supplier',nullif(btrim(r.new_supplier),''),'business_date',r.business_date,
    'inventory_log_created_at',case when c.id is not null then c.source_snapshot->>'inventory_log_created_at'
      else to_char(r.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US')||'+00:00' end,
    'source',r.source,'reason',r.reason
  ));
  if r.purchase_supplier_partner_id is not null then
    source_economics := source_economics || jsonb_build_object('purchase_supplier_partner_id',r.purchase_supplier_partner_id);
  end if;
  candidate_economics := inventory_ledger_private.economics(c.source_snapshot);
  matches_source := candidate_economics=source_economics or (
    c.status='confirmed' and c.source_snapshot->>'purchase_supplier_partner_id' is null
    and r.purchase_supplier_partner_id is not null
    and candidate_economics-'purchase_supplier_partner_id'=source_economics-'purchase_supplier_partner_id'
    and exists(select 1 from public.business_partner_ledger_parties bp
      join public.business_partners partner on partner.id=bp.business_partner_id and partner.is_active
      where bp.business_partner_id=r.purchase_supplier_partner_id and bp.ledger_party_id=t.party_id)
  );

  matches_transaction := (t.source_type='inventory_purchase_log' and t.source_key=c.source_key
    or t.source_type='inventory_purchase_candidate' and t.source_key='candidate:'||c.id
    or t.source_type='inventory_purchase_rebook' and t.source_snapshot->>'inventory_log_id'=p_root::text
       and t.correction_of_id is not null)
    and t.source_fingerprint=c.source_fingerprint;
  if c.status='dismissed' and nullif(btrim(c.dismissal_reason),'') is not null and matches_source then
    -- Like the projector, reuse the exclusion only for the same source economics.
    state := 'clear';
  elsif c.status='confirmed' and t.status='confirmed' and matches_transaction and matches_source then
    -- Keep intentional manual amounts, payment modes, allocations and display drift.
    state := 'clear';
  elsif quantity=0 and cardinality(family)>0
        and (c.id is null or (c.status='dismissed' and c.dismissal_reason='Inventory purchase fully cancelled')) then
    state := 'clear';
  elsif public.ledger_month_is_closed_v1(date_trunc('month',r.business_date)::date)
      or (c.proposed_recognition_month is not null and public.ledger_month_is_closed_v1(c.proposed_recognition_month))
      or (t.recognition_month is not null and public.ledger_month_is_closed_v1(t.recognition_month))
      or (t.business_date is not null and public.ledger_month_is_closed_v1(date_trunc('month',t.business_date)::date))
      or s.code='MONTH_CLOSED' then
    state := 'protected';
  elsif c.status='pending' and c.resolved_transaction_id is null and matches_source
        and c.proposed_amount=amount and amount>0 then state := 'pending';
  elsif c.status='confirmed' and (t.id is null or matches_transaction is distinct from true) then state := 'review';
  elsif c.status='confirmed' and t.status='cancelled' then state := 'clear';
  elsif s.status='failed' and s.code ~ '^[0-9A-Z]{5}$'
        and amount>0 and inventory_ledger_private.economics(failed_snapshot)=source_economics
        and coalesce(failed_snapshot->'inventory_correction_log_ids','[]'::jsonb)=to_jsonb(coalesce(family,'{}'::bigint[]))
        and not (c.status is not distinct from 'confirmed' and t.amount is distinct from c.proposed_amount) then
    state := 'failed';
    focus_id := s.inventory_log_id;
  elsif c.status='dismissed' then
    -- A cached DISMISSED_SOURCE or PURCHASE_CANCELLED cannot clear a changed purchase.
    state := case when candidate_economics is null then 'unknown' else 'review' end;
    focus_id := coalesce(s.inventory_log_id,p_root);
  elsif s.status in ('review_required','failed') or c.status in ('confirmed','pending') then
    state := case when s.code in ('DISMISSED_SOURCE','PURCHASE_CANCELLED') then 'clear' else 'review' end;
    focus_id := coalesce(s.inventory_log_id,p_root);
  elsif s.status='synced' then state := 'clear';
  end if;
  if focus_id<>p_root then select l.business_date into focus_date from public.inventory_logs l where l.id=focus_id; end if;
  return next;
end $$;

create function public.ledger_inventory_work_summary_v1(p_month date)
returns jsonb language sql stable security definer set search_path = pg_catalog, public as $$
  with sources as materialized (
    select distinct root from (
      select coalesce(l.correction_of_inventory_log_id,l.id) root
      from public.ledger_inventory_projection_status p
      join public.inventory_logs l on l.id=p.inventory_log_id
      where p.status in ('pending','failed','review_required')
        or (p.status='synced' and p.code='NOT_A_PURCHASE' and l.reason='purchase'
            and l.source='quick_save' and l.change_quantity<0 and l.correction_of_inventory_log_id is null)
      union
      select substring(c.source_key from 15)::bigint
      from public.ledger_candidates c
      where c.source_type='inventory_purchase_log' and c.status='pending'
        and c.source_key ~ '^inventory-log:[1-9][0-9]{0,15}$'
    ) keys order by root limit 501
  ), work as materialized (
    select sources.root,w.* from sources cross join lateral notification_private.inventory_projection_work(sources.root) w
    where (select count(*) from sources)<=500
  ), visible as (
    select * from work where state in ('pending','review','failed')
  ), ranked as (
    select *,row_number() over(partition by state order by (date_trunc('month',focus_date)=p_month) desc,focus_date,root) as position
    from visible
  )
  select jsonb_build_object('complete',(select count(*) from sources)<=500 and not exists(select 1 from work where state='unknown'),
    'total',(select count(*) from visible),
    'selected',(select count(*) from visible where date_trunc('month',focus_date)=p_month),
    'groups',coalesce((select jsonb_object_agg(g.state,to_jsonb(g)-'state') from (
      select state,count(*) count,count(*) filter(where date_trunc('month',focus_date)=p_month) selected,
        jsonb_agg(jsonb_build_object('rootId',root,'logId',focus_id,'date',focus_date) order by position) filter(where position<=4) targets
      from ranked group by state
    ) g),'{}'::jsonb))
$$;

create function notification_private.inventory_failure_context() returns jsonb
language sql stable set search_path = pg_catalog, public as $$
  select jsonb_build_object('revision',p.revision,'enabled',p.enabled,'push',p.push_enabled,
    'all',case when ga.push_enabled then ga.off_generation end,
    'ledger',case when sa.push_enabled then sa.off_generation end,
    'recipients',case when p.enabled then coalesce((
       select jsonb_object_agg(a.id::text,true) from public.users u
       cross join lateral notification_private.actor(u.id) a
       where lower(btrim(u.role)) in ('owner','master') and notification_private.can_see(
         array['owner','master'],true,true,p.rules,a.id,a.role,a.part)
    ),'{}'::jsonb) else '{}'::jsonb end)
  from notification_private.policies p
  join notification_private.push_scopes ga on ga.code='ALL'
  join notification_private.push_scopes sa on sa.code='LEDGER'
  where p.type_code='ledger.inventory_projection_failed'
$$;

create function notification_private.inventory_failure_steady(ctx jsonb, for_push boolean) returns boolean
language sql stable set search_path = pg_catalog as $$
  select coalesce(ctx->>'enabled'='true' and p.enabled and (ctx->>'revision')::integer<=p.revision
    and not exists(select 1 from notification_private.policy_audit a
      where a.type_code=p.type_code and a.revision>(ctx->>'revision')::integer
        and (a.after_policy->>'enabled' is distinct from 'true'
          or (for_push and a.after_policy->>'pushEnabled' is distinct from 'true')))
    and (not for_push or (ctx->>'push'='true' and p.push_enabled and ga.push_enabled and sa.push_enabled
      and (ctx->>'all')::bigint=ga.off_generation and (ctx->>'ledger')::bigint=sa.off_generation)),false)
  from notification_private.policies p
  join notification_private.push_scopes ga on ga.code='ALL'
  join notification_private.push_scopes sa on sa.code='LEDGER'
  where p.type_code='ledger.inventory_projection_failed'
$$;

create function notification_private.inventory_failure_key(root bigint, generation uuid) returns text
language sql immutable strict set search_path=pg_catalog as $$
  select 'inventory-projection:'||root||':'||generation
$$;

-- Invoked while holding the source lock. A row held by another writer is never waited on.
create function notification_private.materialize_inventory_projection_witness(p_root bigint) returns void
language plpgsql set search_path=pg_catalog as $$
declare w notification_private.inventory_projection_witnesses%rowtype;
  existing_generation uuid; existing_active boolean;
begin
  select * into w from notification_private.inventory_projection_witnesses where source_id=p_root;
  if not found then return; end if;
  select generation,active into existing_generation,existing_active
    from notification_private.inventory_projection_occurrences where source_id=p_root for update nowait;
  if (existing_generation,existing_active) is not distinct from (w.generation,w.active) then return; end if;
  insert into notification_private.inventory_projection_occurrences as o
    (source_id,generation,occurred_at,context,active,completed)
  values(w.source_id,w.generation,w.occurred_at,w.context,w.active,
    not w.active or coalesce(w.context->>'enabled','false')<>'true')
  on conflict(source_id) do update set generation=excluded.generation,occurred_at=excluded.occurred_at,
    context=excluded.context,active=excluded.active,completed=excluded.completed,
    notification_id=case when o.generation=excluded.generation then o.notification_id end
  where (o.generation,o.active) is distinct from (excluded.generation,excluded.active);
end $$;

-- The projector holds the source lock before recording its audit. A resolving writer which
-- has only its own candidate/transaction lock can still close the independent witness with
-- NOWAIT. Materialization never waits for the source lock or for the delivery-facing row.
create function notification_private.stamp_inventory_projection_failure() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
declare root bigint; projection_source bigint; source_key text; may_open boolean := false;
  previous notification_private.inventory_projection_witnesses%rowtype;
  actual record; ctx jsonb;
begin
  if tg_table_name='ledger_audit_logs' then
    projection_source := new.entity_id;
    may_open := new.after_snapshot->>'status'='failed';
  else
    source_key := new.source_key;
    if new.source_type='inventory_purchase_candidate' and source_key ~ '^candidate:[1-9][0-9]{0,15}$' then
      select c.source_key into source_key from public.ledger_candidates c where c.id=substring(new.source_key from 11)::bigint
        and c.source_type='inventory_purchase_log';
    elsif new.source_type='inventory_purchase_rebook' then
      source_key := 'inventory-log:'||(new.source_snapshot->>'inventory_log_id');
    elsif new.source_type is distinct from 'inventory_purchase_log' then return null;
    end if;
    if source_key is null or source_key !~ '^inventory-log:[1-9][0-9]{0,15}$' then return null; end if;
    projection_source := substring(source_key from 15)::bigint;
  end if;
  select coalesce(l.correction_of_inventory_log_id,l.id) into root from public.inventory_logs l where l.id=projection_source;
  if root is null then return null; end if;
  select * into previous from notification_private.inventory_projection_witnesses
    where source_id=root and (may_open or active) for update nowait;
  if not may_open and not coalesce(previous.active,false) then return null; end if;
  if previous.source_id is null and may_open then
    if new.before_snapshot->'projection'->>'status'='failed' then return null; end if;
    if exists(select 1 from public.inventory_logs child
      join public.ledger_inventory_projection_status p on p.inventory_log_id=child.id
      where (child.id=root or child.correction_of_inventory_log_id=root)
        and child.id<>projection_source and p.status='failed') then return null; end if;
  end if;
  -- Read the accounting facts after locking the witness, never update from a prior
  -- observation of the generation. A failed earlier delivery-state write is irrelevant.
  select * into actual from notification_private.inventory_projection_work(root);
  if previous.active and actual.state in ('clear','pending','protected') then
    update notification_private.inventory_projection_witnesses set active=false
      where source_id=root and generation=previous.generation;
  elsif may_open and not coalesce(previous.active,false) and actual.state='failed'
        and actual.failure_audit_id=new.id and new.id>coalesce(previous.audit_id,0)
        and pg_try_advisory_xact_lock(hashtext('ledger_inventory_candidate:inventory-log:'||root)) then
    ctx := notification_private.inventory_failure_context();
    insert into notification_private.inventory_projection_witnesses(source_id,audit_id,generation,occurred_at,context,active)
    values(root,new.id,gen_random_uuid(),clock_timestamp(),ctx,true)
    on conflict(source_id) do update set audit_id=excluded.audit_id,generation=excluded.generation,
      occurred_at=excluded.occurred_at,context=excluded.context,active=true
      where not inventory_projection_witnesses.active and inventory_projection_witnesses.audit_id<excluded.audit_id;
  else
    return null;
  end if;
  if pg_try_advisory_xact_lock(hashtext('ledger_inventory_candidate:inventory-log:'||root)) then
    begin
      perform notification_private.materialize_inventory_projection_witness(root);
    exception when others then
      raise warning 'Inventory projection notification state deferred (%)', SQLSTATE;
    end;
  end if;
  return null;
exception when others then
  raise warning 'Inventory projection notification witness unavailable (%)', SQLSTATE;
  return null;
end $$;

create trigger ledger_inventory_projection_work_audit_stamp
after insert on public.ledger_audit_logs
for each row when (new.entity_type='inventory_log' and new.action='inventory_source_projected')
execute function notification_private.stamp_inventory_projection_failure();
create trigger ledger_inventory_candidate_work_stamp
after update of status,resolved_transaction_id on public.ledger_candidates
for each row when (new.source_type='inventory_purchase_log')
execute function notification_private.stamp_inventory_projection_failure();
create trigger ledger_inventory_transaction_work_stamp
after update of status on public.ledger_transactions
for each row when (new.source_type in ('inventory_purchase_log','inventory_purchase_candidate','inventory_purchase_rebook')
  and old.status is distinct from new.status)
execute function notification_private.stamp_inventory_projection_failure();

create function notification_private.inventory_failure_push_current(p_type text,p_key text,p_subject text,p_at timestamptz)
returns boolean language sql stable set search_path=pg_catalog,public as $$
  select case when p_type is distinct from 'ledger.inventory_projection_failed' then true
    else p_at>now()-interval '1 hour' and exists(
      select 1 from notification_private.inventory_projection_occurrences s
      cross join lateral notification_private.inventory_projection_work(s.source_id) w
      where s.source_id=case when p_subject ~ '^[1-9][0-9]{0,15}$' then p_subject::bigint end
        and s.active and s.occurred_at=p_at and w.state='failed'
        and exists(select 1 from notification_private.inventory_projection_witnesses ev
          where ev.source_id=s.source_id and ev.generation=s.generation and ev.active)
        and p_key=notification_private.inventory_failure_key(s.source_id,s.generation)
        and notification_private.inventory_failure_steady(s.context,true))
    end
$$;

create function public.ledger_inventory_work_sync_v1(p_root bigint,p_generation uuid,p_notification bigint default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public set lock_timeout='400ms' as $$
declare s notification_private.inventory_projection_occurrences%rowtype; n notification_private.notifications%rowtype;
  w record; v_result jsonb; k text;
  v_type constant text := 'ledger.inventory_projection_failed';
begin
  if p_root is null or p_root<=0 or p_generation is null then return jsonb_build_object('status','invalid_input'); end if;
  if not pg_try_advisory_xact_lock(hashtext('ledger_inventory_candidate:inventory-log:'||p_root)) then
    return jsonb_build_object('status','busy');
  end if;
  perform notification_private.materialize_inventory_projection_witness(p_root);
  select * into s from notification_private.inventory_projection_occurrences where source_id=p_root for update nowait;
  if not found then return jsonb_build_object('status','obsolete'); end if;
  k:=notification_private.inventory_failure_key(p_root,p_generation);
  if p_notification is not null or s.generation=p_generation then
    select * into n from notification_private.notifications e
    where e.id=coalesce(p_notification,s.notification_id) and e.type_code=v_type
      and e.dedupe_key=k and e.subject_id=p_root::text and e.status='open';
  end if;
  if s.generation<>p_generation or not s.active then
    if n.id is not null then return public.notification_resolve_v1(n.id,v_type,k,'inventory_projection_no_longer_failed',null); end if;
    return jsonb_build_object('status','obsolete');
  end if;
  select * into w from notification_private.inventory_projection_work(p_root);
  if w.state in ('clear','pending','protected') then
    perform 1 from notification_private.inventory_projection_witnesses
      where source_id=p_root and generation=p_generation and active for update nowait;
    update notification_private.inventory_projection_witnesses set active=false
    where source_id=p_root and generation=p_generation and active;
    update notification_private.inventory_projection_occurrences set active=false,completed=true
    where source_id=p_root and generation=p_generation;
    if n.id is not null then return public.notification_resolve_v1(n.id,v_type,k,'inventory_projection_no_longer_failed',null); end if;
    return jsonb_build_object('status','obsolete');
  end if;
  if w.state is distinct from 'failed' or s.completed then return jsonb_build_object('status','observed'); end if;

  perform 1 from notification_private.policies p where p.type_code=v_type for share nowait;
  if not notification_private.inventory_failure_steady(s.context,false) then
    update notification_private.inventory_projection_occurrences set completed=true where source_id=p_root;
    return jsonb_build_object('status','disabled');
  end if;
  perform 1 from notification_private.push_scopes where code in ('ALL','LEDGER') order by code for share nowait;
  -- Avoid blocking the accounting writer on the shared notification creation gate.
  if not pg_try_advisory_xact_lock(20261126,1) then return jsonb_build_object('status','busy'); end if;
  if exists(select 1 from notification_private.notifications e where e.type_code=v_type
      and e.subject_id=p_root::text and e.status='open' and e.dedupe_key<>k) then
    return jsonb_build_object('status','busy');
  end if;
  v_result:=public.notification_upsert_v2(v_type,k,jsonb_build_object(
    'titleKo','입고 장부 반영 실패','titleVi','Không thể ghi sổ phiếu nhập',
    'bodyKo','장부내역에서 해당 입고를 확인해 주세요.','bodyVi','Vui lòng kiểm tra phiếu nhập trong sổ.',
    'subjectType','inventory_purchase','subjectId',p_root::text,
    'href','/admin/ledger/entries?month='||to_char(w.focus_date,'YYYY-MM')||
      '&inventoryLogId='||w.focus_id||'&sourceKey=inventory-log%3A'||w.focus_id||'&inventoryProjection=1'
  ),s.occurred_at);
  if v_result->>'status' in ('created','observed') then
    update notification_private.inventory_projection_occurrences set completed=true,notification_id=(v_result->>'id')::bigint
    where source_id=p_root and generation=p_generation;
  end if;
  return v_result;
exception when lock_not_available then
  return jsonb_build_object('status','busy');
end $$;

create function public.ledger_inventory_work_candidates_v1(p_after_root bigint,p_after_event bigint,p_source bigint default null)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  with pending as materialized (
    select s.source_id,s.generation,null::bigint event_id
    from notification_private.inventory_projection_witnesses s
    left join notification_private.inventory_projection_occurrences o on o.source_id=s.source_id
    where s.active and s.context->>'enabled'='true' and s.source_id>p_after_root
      and (o.generation is distinct from s.generation or not o.completed)
      and (p_source is null or s.source_id=(select coalesce(l.correction_of_inventory_log_id,l.id)
          from public.inventory_logs l where l.id=p_source))
    order by s.source_id limit 2
  ), closing as materialized (
    select s.source_id,substring(n.dedupe_key from '[0-9a-f-]{36}$')::uuid generation,n.id event_id
    from notification_private.notifications n
    join notification_private.inventory_projection_occurrences s
      on s.source_id=case when n.subject_id ~ '^[1-9][0-9]{0,15}$' then n.subject_id::bigint end
    where p_source is null and n.id>p_after_event and n.type_code='ledger.inventory_projection_failed' and n.status='open'
      and n.dedupe_key ~ '^inventory-projection:[1-9][0-9]{0,15}:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
    order by n.id limit 2
  )
  select jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(x)) from (
    select * from pending union all select * from closing
  ) x),'[]'::jsonb),'afterRoot',coalesce((select max(source_id) from pending),0),
  'afterEvent',coalesce((select max(event_id) from closing),0))
$$;

create function public.notification_inventory_projection_push_ready_v1(p_delivery_id bigint,p_claim_token uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  select jsonb_build_object('send',exists (
    select 1 from notification_private.push_deliveries d
    join notification_private.notifications n on n.id=d.notification_id
    join notification_private.types t on t.code=n.type_code
    join notification_private.policies p on p.type_code=n.type_code
    join notification_private.push_subscriptions s on s.id=d.subscription_id
    left join notification_private.push_devices dv on dv.device_hash=s.device_hash
    cross join lateral notification_private.actor(d.user_id) a
    where d.id=p_delivery_id and d.claim_token=p_claim_token and d.status='sending'
      and d.expires_at>now()+interval '5 seconds' and n.status='open' and t.code='ledger.inventory_projection_failed'
      and s.status='active' and s.user_id=d.user_id and s.expires_at>now() and dv.retired_at is null
      and not coalesce(dv.generation>s.device_generation and dv.user_id is distinct from s.user_id,false)
      and notification_private.can_push(t.access_roles,p.enabled,p.push_enabled,p.rules,a.id,a.role,a.part)
      and notification_private.inventory_failure_push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
  ))
$$;

-- Preserve current ATT and POS paths and grants. Add one type-specific guard at each common gate.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.enqueue_push_deliveries()', $old$and notification_private.push_scopes_steady_since$old$,
      $new$and notification_private.inventory_failure_push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
    and notification_private.push_scopes_steady_since$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$when a.id is null then 'recipient_inactive'$old$,
      $new$when g.type_code='ledger.inventory_projection_failed' and not exists (
        select 1 from notification_private.notifications pn where pn.id=r.notification_id
          and notification_private.inventory_failure_push_current(pn.type_code,pn.dedupe_key,pn.subject_id,pn.occurred_at)
      ) then 'resolved'
      when a.id is null then 'recipient_inactive'$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)', $old$v_severity := coalesce(p_payload ->> 'severity', v_type.default_severity);$old$,
      $new$v_severity := coalesce(p_payload ->> 'severity', v_type.default_severity);
  if p_type_code='ledger.inventory_projection_failed' and not exists (
    select 1 from notification_private.inventory_projection_occurrences ios
    cross join lateral notification_private.inventory_projection_work(ios.source_id) w
    where ios.active and not ios.completed and w.state='failed'
      and exists(select 1 from notification_private.inventory_projection_witnesses ev
        where ev.source_id=ios.source_id and ev.generation=ios.generation and ev.active)
      and ios.source_id=case when p_payload->>'subjectId' ~ '^[1-9][0-9]{0,15}$'
        then (p_payload->>'subjectId')::bigint end and ios.occurred_at=p_occurred_at
      and notification_private.inventory_failure_key(ios.source_id,ios.generation)=p_dedupe_key
      and notification_private.inventory_failure_steady(ios.context,false)
  ) then return jsonb_build_object('status','obsolete'); end if;$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)', $old$and notification_private.pos_inventory_event_allowed(v_id, p_type_code, a.role, a.part);
  get diagnostics v_count$old$,
      $new$and notification_private.pos_inventory_event_allowed(v_id, p_type_code, a.role, a.part)
    and (p_type_code<>'ledger.inventory_projection_failed' or exists (
      select 1 from notification_private.inventory_projection_occurrences ios
      where ios.active and ios.source_id=case when p_payload->>'subjectId' ~ '^[1-9][0-9]{0,15}$'
        then (p_payload->>'subjectId')::bigint end and ios.occurred_at=p_occurred_at
        and notification_private.inventory_failure_key(ios.source_id,ios.generation)=p_dedupe_key
        and (ios.context->'recipients') ? a.id::text
    ));
  get diagnostics v_count$new$)
  ) p(signature,anchor,replacement) loop
    definition:=replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,''))<>length(change.anchor) then
      raise exception 'Unexpected inventory notification baseline: %',change.signature;
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

revoke all on function notification_private.inventory_projection_work(bigint),
  notification_private.inventory_failure_context(),notification_private.inventory_failure_steady(jsonb,boolean),
  notification_private.inventory_failure_key(bigint,uuid),notification_private.stamp_inventory_projection_failure(),
  notification_private.materialize_inventory_projection_witness(bigint),
  notification_private.inventory_failure_push_current(text,text,text,timestamptz)
from public,anon,authenticated,service_role;
revoke all on function public.ledger_inventory_work_summary_v1(date),
  public.ledger_inventory_work_sync_v1(bigint,uuid,bigint),public.ledger_inventory_work_candidates_v1(bigint,bigint,bigint),
  public.notification_inventory_projection_push_ready_v1(bigint,uuid)
from public,anon,authenticated;
grant execute on function public.ledger_inventory_work_summary_v1(date),
  public.ledger_inventory_work_sync_v1(bigint,uuid,bigint),public.ledger_inventory_work_candidates_v1(bigint,bigint,bigint),
  public.notification_inventory_projection_push_ready_v1(bigint,uuid)
to service_role;

commit;
