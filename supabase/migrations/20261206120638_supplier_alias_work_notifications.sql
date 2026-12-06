begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table notification_private.types
  drop constraint types_domain_check,
  drop constraint types_sensitive_domain_ceiling,
  add constraint types_domain_check check (domain in
    ('attendance','inventory','sales','pos','tables','reservations','payroll','ledger','system','partner')),
  add constraint types_sensitive_domain_ceiling check (
    domain not in ('payroll','ledger','partner') or access_roles <@ array['owner','master']::text[]);
alter table notification_private.policies add constraint supplier_alias_work_no_push
  check (type_code <> 'partner.supplier_registration_pending' or not push_enabled);

insert into notification_private.types(code,domain,access_roles,default_severity)
values ('partner.supplier_registration_pending','partner',array['owner','master'],'normal');
insert into notification_private.policies(type_code,enabled,in_app_enabled,push_enabled,rules)
values ('partner.supplier_registration_pending',false,true,false,
  '{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb);
-- PARTNER is the app grouping. Deliberately omit this type from the push routing table.

create table notification_private.supplier_alias_work (
  alias_id bigint primary key,
  generation bigint not null,
  generation_xmin xid8 not null,
  active boolean not null,
  occurred_at timestamptz,
  log_id bigint,
  context jsonb,
  completed boolean not null default false
);
-- First-use proof is independent of the mutable state row. A delayed or failed
-- materialization can use committed proof without inferring past policy from today's policy.
create table notification_private.supplier_alias_use_proof (
  alias_id bigint not null,
  generation bigint not null,
  log_id bigint not null,
  occurred_at timestamptz not null,
  context jsonb not null,
  source_xid xid8 not null,
  committed_predecessor bigint,
  primary key (alias_id,generation,occurred_at,log_id)
);
-- Kept independently of work materialization and the primary receipt proof.
-- No policy context is reconstructed during recovery.
create table notification_private.supplier_alias_capture (
  alias_id bigint primary key,
  generation bigint not null,
  generation_xmin xid8 not null,
  reopen boolean not null,
  occurred_at timestamptz,
  log_id bigint,
  context jsonb,
  source_xid xid8,
  committed_predecessor bigint,
  unknown boolean not null default false
);
alter table notification_private.supplier_alias_work enable row level security;
alter table notification_private.supplier_alias_use_proof enable row level security;
alter table notification_private.supplier_alias_capture enable row level security;
revoke all on notification_private.supplier_alias_work,notification_private.supplier_alias_use_proof,
  notification_private.supplier_alias_capture
  from public,anon,authenticated,service_role;

-- Find an earlier use even when every notification evidence write failed.
-- Probe one supplier's history from the authoritative alias transition only.
create index inventory_logs_supplier_alias_evidence_idx
  on public.inventory_logs(lower(btrim(new_supplier)),created_at,id)
  where reason='purchase' and purchase_supplier_partner_id is null and new_supplier is not null;

create function notification_private.supplier_alias_policy_context() returns jsonb
language sql stable set search_path=pg_catalog,public as $$
  select jsonb_build_object('revision',p.revision,'eligible',p.enabled and p.in_app_enabled,
    'recipients',case when p.enabled and p.in_app_enabled then coalesce((
      select jsonb_object_agg(a.id::text,true) from public.users u
      cross join lateral notification_private.actor(u.id) a
      where lower(btrim(u.role::text)) in ('owner','master')
        and notification_private.can_see(array['owner','master'],true,true,p.rules,a.id,a.role,a.part)
    ),'{}'::jsonb) else '{}'::jsonb end)
  from notification_private.policies p where p.type_code='partner.supplier_registration_pending'
$$;

create function notification_private.supplier_alias_policy_steady(ctx jsonb) returns boolean
language sql stable set search_path=pg_catalog as $$
  select coalesce(ctx->>'eligible'='true' and p.enabled and p.in_app_enabled
    and (ctx->>'revision')::integer <= p.revision
    and not exists(select 1 from notification_private.policy_audit a
      where a.type_code=p.type_code and a.revision>(ctx->>'revision')::integer
        and (a.after_policy->>'enabled' is distinct from 'true'
          or a.after_policy->>'inAppEnabled' is distinct from 'true')),false)
  from notification_private.policies p where p.type_code='partner.supplier_registration_pending'
$$;

create function notification_private.supplier_alias_key(p_alias bigint,p_generation bigint) returns text
language sql immutable strict set search_path=pg_catalog as $$
  select 'supplier-alias:'||p_alias||':'||p_generation
$$;

create function notification_private.supplier_alias_latest_audit(p_alias bigint)
returns public.business_partner_supplier_alias_audit_logs
language sql stable set search_path=pg_catalog,public as $$
  select a.* from public.business_partner_supplier_alias_audit_logs a
  where a.supplier_alias_id=p_alias order by a.id desc limit 1
$$;

-- The business audit supplies the generation. No scan or backfill at install.
-- A reopen is initialized only by v4 after its actual audited successful action.
create function notification_private.supplier_alias_observe_transition(p_alias bigint,p_audit bigint,p_reopen boolean)
returns void language plpgsql set search_path=pg_catalog,public set lock_timeout='400ms' as $$
declare a public.business_partner_supplier_alias_audit_logs;
  live public.business_partner_supplier_aliases;
  ctx jsonb;
  observed_at timestamptz;
  observation_floor xid8 := least(pg_snapshot_xmin(pg_current_snapshot()),pg_current_xact_id());
begin
  select * into a from notification_private.supplier_alias_latest_audit(p_alias);
  select * into live from public.business_partner_supplier_aliases where id=p_alias;
  if a.id is distinct from p_audit or live.status is distinct from a.after_snapshot->>'status'
      or a.after_snapshot->>'id' is distinct from live.id::text
      or a.after_snapshot->>'normalized_name' is distinct from live.normalized_name then return; end if;
  if live.status in ('linked','ignored','archived') and a.action in (
    'candidate_linked_new_partner','candidate_linked_existing_partner','candidate_ignored','candidate_archived') then
    update notification_private.supplier_alias_work set active=false,completed=true where alias_id=p_alias and active;
    return;
  end if;
  if live.status is distinct from 'pending' or live.business_partner_id is not null then return; end if;
  if p_reopen and a.action='candidate_reopened' and a.before_snapshot->>'status'='ignored'
      and notification_private.is_policy_admin(a.actor_user_id) then
    observed_at:=clock_timestamp();
    begin
      ctx:=notification_private.supplier_alias_policy_context();
    exception when others then
      raise warning 'Supplier alias reopen context unavailable (alias %, state %)',p_alias,SQLSTATE;
    end;
  elsif p_reopen or (a.action='candidate_created' and a.before_snapshot is not null)
      or (a.action='candidate_reactivated' and a.before_snapshot->>'status' is distinct from 'archived')
      or a.action not in ('candidate_created','candidate_reactivated') then
    return;
  end if;
  begin
    insert into notification_private.supplier_alias_capture(alias_id,generation,generation_xmin,reopen,occurred_at,context,unknown)
    values(p_alias,p_audit,observation_floor,p_reopen,observed_at,ctx,p_reopen and ctx is null)
    on conflict(alias_id) do update set generation=excluded.generation,reopen=excluded.reopen,
      generation_xmin=excluded.generation_xmin,occurred_at=excluded.occurred_at,log_id=null,context=excluded.context,
      source_xid=null,committed_predecessor=null,unknown=excluded.unknown
    where supplier_alias_capture.generation<excluded.generation;
  exception when others then
    raise warning 'Supplier alias notification capture unavailable (alias %, state %)',p_alias,SQLSTATE;
  end;
  begin
    insert into notification_private.supplier_alias_work(alias_id,generation,generation_xmin,active,occurred_at,context,completed)
    values(p_alias,p_audit,observation_floor,true,observed_at,ctx,p_reopen and (ctx->>'eligible'='false') is true)
    on conflict(alias_id) do update set generation=excluded.generation,active=true,occurred_at=excluded.occurred_at,
      generation_xmin=excluded.generation_xmin,log_id=null,context=excluded.context,completed=excluded.completed
    where supplier_alias_work.generation<excluded.generation;
  exception when others then
    raise warning 'Supplier alias notification work deferred (alias %, state %)',p_alias,SQLSTATE;
  end;
exception when others then
  raise warning 'Supplier alias notification transition unavailable (alias %, state %)',p_alias,SQLSTATE;
end $$;

create function notification_private.supplier_alias_audit_trigger() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform notification_private.supplier_alias_observe_transition(new.supplier_alias_id,new.id,false);
  return null;
end $$;
create trigger supplier_alias_notification_audit
  after insert on public.business_partner_supplier_alias_audit_logs
  for each row when (new.action <> 'candidate_reopened')
  execute function notification_private.supplier_alias_audit_trigger();

-- The trigger's DDL lock makes this an audit-ID installation fence. It only
-- enables diagnostics for missing captures, never publication from audit alone.
do $$
begin
  execute format('create function notification_private.supplier_alias_audit_floor() returns bigint
    language sql immutable set search_path=pg_catalog as %L',
    'select ' || coalesce((select max(id) from public.business_partner_supplier_alias_audit_logs),0) || '::bigint');
end $$;

create function notification_private.supplier_alias_materialize_use(p_alias bigint,p_generation bigint)
returns void language plpgsql set search_path=pg_catalog,public set lock_timeout='400ms' as $$
declare proof record;
begin
  perform 1 from notification_private.supplier_alias_work
  where alias_id=p_alias and generation=p_generation and active and occurred_at is null for update nowait;
  if not found then return; end if;
  select p.* into proof from (
    (select log_id,occurred_at,context from notification_private.supplier_alias_use_proof
      where alias_id=p_alias and generation=p_generation order by occurred_at,log_id limit 1)
    union all
    select log_id,occurred_at,context from notification_private.supplier_alias_capture
    where alias_id=p_alias and generation=p_generation and log_id is not null
  ) p order by p.occurred_at,p.log_id limit 1;
  if not found then return; end if;
  update notification_private.supplier_alias_work
    set occurred_at=proof.occurred_at,log_id=proof.log_id,context=proof.context,
      completed=proof.context->>'eligible'='false' is true
    where alias_id=p_alias and generation=p_generation;
end $$;

-- Use the receipt writer's quantity sum and latest-child supplier. Bound the
-- linked family lookup, and fail closed on malformed or unusually long history.
create function notification_private.supplier_alias_receipt_evidence(
  p_log bigint,p_name text,p_introduction boolean,p_lock boolean,p_as_of boolean default false
) returns boolean language plpgsql set search_path=pg_catalog,public as $$
declare evidence public.inventory_logs; root public.inventory_logs; family record;
begin
  select * into evidence from public.inventory_logs where id=p_log;
  if not found or evidence.reason is distinct from 'purchase' or evidence.purchase_supplier_partner_id is not null
    or lower(btrim(evidence.new_supplier)) is distinct from p_name then return false; end if;
  select * into root from public.inventory_logs where id=coalesce(evidence.correction_of_inventory_log_id,evidence.id);
  if not found or root.reason is distinct from 'purchase' or root.correction_of_inventory_log_id is not null
    or root.item_id is distinct from evidence.item_id or coalesce(root.change_quantity,0)<=0 then return null; end if;
  if p_lock then
    perform 1 from public.inventory_logs where id=root.id for share nowait;
    if not found then return false; end if;
  end if;
  with children as materialized (
    select id,item_id,reason,change_quantity,new_supplier,purchase_supplier_partner_id,created_at
    from public.inventory_logs where correction_of_inventory_log_id=root.id
      and (not p_as_of or id<=evidence.id or created_at=evidence.created_at)
    order by id limit 129
  ), prior as (
    select * from children where id<evidence.id and created_at is distinct from evidence.created_at
  )
  select (select count(*) from children) as size,
    (select count(*) from children where item_id is distinct from root.item_id
      or reason is distinct from 'purchase' or change_quantity is null) as invalid,
    root.change_quantity+coalesce((select sum(change_quantity) from children),0) as quantity,
    root.change_quantity+coalesce((select sum(change_quantity) from prior),0) as prior_quantity,
    coalesce((select jsonb_build_array(lower(btrim(new_supplier)),purchase_supplier_partner_id)
      from children order by id desc limit 1),jsonb_build_array(lower(btrim(root.new_supplier)),root.purchase_supplier_partner_id)) as supplier,
    coalesce((select jsonb_build_array(lower(btrim(new_supplier)),purchase_supplier_partner_id)
      from prior order by id desc limit 1),jsonb_build_array(lower(btrim(root.new_supplier)),root.purchase_supplier_partner_id)) as prior_supplier
  into family;
  if family.size>128 or family.invalid>0 then return null; end if;
  return family.quantity>0 and family.supplier=jsonb_build_array(p_name,null::bigint)
    and (not p_introduction or evidence.id=root.id or family.prior_quantity<=0
      or family.prior_supplier<>family.supplier);
end $$;

-- Start times and IDs only bound the index page. A row can be excluded as
-- historical if its tuple transaction predates the generation's oldest active
-- transaction. Within the generation, each competing use needs a committed
-- predecessor witness observed by its writer. Untracked or overlapping uses
-- therefore cannot hand an ON policy to a previously committed receipt.
create function notification_private.supplier_alias_first_receipt_proven(
  p_alias bigint,p_generation bigint,p_log bigint,p_name text
) returns boolean language sql stable set search_path=pg_catalog,public as $$
  with boundary as (
    select coalesce(
      (select generation_xmin from notification_private.supplier_alias_capture where alias_id=p_alias and generation=p_generation),
      (select generation_xmin from notification_private.supplier_alias_work where alias_id=p_alias and generation=p_generation)
    )::text::numeric as full_xid
  ), receipts as materialized (
    select l.id,l.xmin from public.inventory_logs l where lower(btrim(l.new_supplier))=p_name
      and l.reason='purchase' and l.new_supplier is not null and l.purchase_supplier_partner_id is null
    order by l.created_at,l.id limit 10
  )
  select coalesce(b.full_xid is not null
    and pg_snapshot_xmax(pg_current_snapshot())::text::numeric-b.full_xid between 0 and 2147483647
    and (select count(*)<=9 from receipts)
    and not exists(select 1 from receipts l
      where l.id is distinct from p_log
        and age(l.xmin)<=age((b.full_xid%4294967296)::text::xid)
        and notification_private.supplier_alias_receipt_evidence(l.id,p_name,true,false,true) is distinct from false
        and not exists(select 1 from notification_private.supplier_alias_use_proof p
          where p.alias_id=p_alias and p.generation=p_generation and p.log_id=l.id and p.committed_predecessor=p_log)
        and not exists(select 1 from notification_private.supplier_alias_capture c
          where c.alias_id=p_alias and c.generation=p_generation and c.log_id=l.id and c.committed_predecessor=p_log)),false)
  from boundary b
$$;

create function notification_private.supplier_alias_inventory_use_trigger() returns trigger
language plpgsql security definer set search_path=pg_catalog set lock_timeout='400ms' as $$
declare a public.business_partner_supplier_aliases; generation_id bigint;
  ctx jsonb; observed_at timestamptz; captured boolean:=false;
  receipt_xid xid8; predecessor bigint;
begin
  select * into a from public.business_partner_supplier_aliases where normalized_name=lower(btrim(new.new_supplier))
    and status='pending' and business_partner_id is null;
  if not found then return null; end if;
  generation_id:=(notification_private.supplier_alias_latest_audit(a.id)).id;
  if not exists(select 1 from notification_private.supplier_alias_capture c
    where c.alias_id=a.id and c.generation=generation_id and not c.reopen and not c.unknown)
    and not exists(select 1 from notification_private.supplier_alias_work w
      where w.alias_id=a.id and w.generation=generation_id and w.active and w.occurred_at is null) then
    return null;
  end if;
  if exists(select 1 from notification_private.supplier_alias_work w
    where w.alias_id=a.id and w.generation=generation_id and w.completed)
    or notification_private.supplier_alias_receipt_evidence(new.id,a.normalized_name,true,false) is distinct from true then
    return null;
  end if;
  -- A visible proof from an already committed transaction gives a strict
  -- happens-before relation, even if this receipt's transaction began earlier.
  select w.log_id into predecessor from (
    (select p.log_id,p.source_xid,p.occurred_at from notification_private.supplier_alias_use_proof p
      where p.alias_id=a.id and p.generation=generation_id order by p.occurred_at,p.log_id limit 1)
    union all
    select c.log_id,c.source_xid,c.occurred_at from notification_private.supplier_alias_capture c
      where c.alias_id=a.id and c.generation=generation_id and c.log_id is not null
  ) w where pg_xact_status(w.source_xid)='committed' order by w.occurred_at,w.log_id limit 1;
  receipt_xid:=pg_current_xact_id();
  observed_at:=clock_timestamp();
  begin
    ctx:=notification_private.supplier_alias_policy_context();
  exception when others then
    raise warning 'Supplier alias receipt context unavailable (log %, state %)',new.id,SQLSTATE;
  end;
  begin
    insert into notification_private.supplier_alias_use_proof(alias_id,generation,log_id,occurred_at,context,source_xid,committed_predecessor)
    values(a.id,generation_id,new.id,observed_at,ctx,receipt_xid,predecessor);
  exception when others then
    raise warning 'Supplier alias notification receipt proof deferred (log %, state %)',new.id,SQLSTATE;
    -- Preserve the original context even when the primary proof write failed.
    begin
      update notification_private.supplier_alias_capture
        set occurred_at=observed_at,log_id=new.id,context=ctx,source_xid=receipt_xid,
          committed_predecessor=predecessor,unknown=ctx is null
        where alias_id=a.id and generation=generation_id and not reopen and occurred_at is null;
      captured:=found or exists(select 1 from notification_private.supplier_alias_capture
        where alias_id=a.id and generation=generation_id and occurred_at is not null);
    exception when others then
      raise warning 'Supplier alias receipt fallback unavailable (log %, state %)',new.id,SQLSTATE;
    end;
    if not captured then
      -- If only work storage is available, preserve the source without letting
      -- later receipts substitute policy for an unrecorded earlier receipt.
      perform 1 from notification_private.supplier_alias_work where alias_id=a.id
        and generation=generation_id and occurred_at is null for update nowait;
      update notification_private.supplier_alias_work
        set occurred_at=observed_at,log_id=new.id,context=null
        where alias_id=a.id and generation=generation_id and occurred_at is null;
    end if;
  end;
  begin
    perform notification_private.supplier_alias_materialize_use(a.id,generation_id);
  exception when others then
    raise warning 'Supplier alias notification materialization deferred (alias %, state %)',a.id,SQLSTATE;
  end;
  return null;
exception when others then
  raise warning 'Supplier alias notification use unavailable (log %, state %)',new.id,SQLSTATE;
  return null;
end $$;

create constraint trigger supplier_alias_notification_use
  after insert on public.inventory_logs deferrable initially deferred
  for each row when (new.reason='purchase' and new.purchase_supplier_partner_id is null
    and new.new_supplier is not null and (new.change_quantity>0 or new.correction_of_inventory_log_id is not null))
  execute function notification_private.supplier_alias_inventory_use_trigger();

create function notification_private.supplier_alias_payload(p_alias bigint,p_name text) returns jsonb
language sql immutable set search_path=pg_catalog as $$
  select jsonb_build_object(
    'titleKo','거래처 등록대기','titleVi','Nhà cung cấp chờ đăng ký',
    'bodyKo',left(regexp_replace(p_name,'[[:cntrl:]]',' ','g'),80)||' · 거래처 등록을 확인해 주세요.',
    'bodyVi',left(regexp_replace(p_name,'[[:cntrl:]]',' ','g'),80)||' · Vui lòng kiểm tra đăng ký.',
    'subjectType','supplier_alias','subjectId',p_alias::text,'href','/admin/partners/candidates/'||p_alias)
$$;

-- The earliest evidence fixes occurrence policy. Another bounded, committed
-- receipt can prove current use if the original family was subsequently edited.
create function notification_private.supplier_alias_current_receipt(
  p_alias bigint,p_generation bigint,p_first_log bigint,p_name text
) returns boolean language plpgsql set search_path=pg_catalog,public as $$
declare proof record;
begin
  if notification_private.supplier_alias_receipt_evidence(p_first_log,p_name,false,true) then return true; end if;
  for proof in select p.log_id from (
    (select log_id,occurred_at from notification_private.supplier_alias_use_proof
      where alias_id=p_alias and generation=p_generation and log_id<>p_first_log
      order by occurred_at desc,log_id desc limit 7)
    union all
    select log_id,occurred_at from notification_private.supplier_alias_capture
      where alias_id=p_alias and generation=p_generation and log_id<>p_first_log
  ) p order by occurred_at desc,log_id desc limit 7
  loop
    if notification_private.supplier_alias_receipt_evidence(proof.log_id,p_name,false,true) then return true; end if;
  end loop;
  return false;
end $$;

-- Both common RPCs validate the exact generation even for direct service_role calls.
create function notification_private.supplier_alias_can_write(p_key text,p_payload jsonb,p_at timestamptz) returns boolean
language sql volatile set search_path=pg_catalog,public as $$
  select exists(select 1 from notification_private.supplier_alias_work s
    join public.business_partner_supplier_aliases a on a.id=s.alias_id
    where s.alias_id=case when p_payload->>'subjectId' ~ '^[1-9][0-9]{0,15}$'
      then (p_payload->>'subjectId')::bigint end
      and a.status='pending' and a.business_partner_id is null and s.active and not s.completed
      and s.occurred_at=p_at and notification_private.supplier_alias_key(s.alias_id,s.generation)=p_key
      and (notification_private.supplier_alias_latest_audit(s.alias_id)).id=s.generation
      and not exists(select 1 from notification_private.supplier_alias_capture c
        where c.alias_id=s.alias_id and c.generation=s.generation and c.unknown)
      and (s.log_id is null or notification_private.supplier_alias_current_receipt(s.alias_id,s.generation,
        s.log_id,a.normalized_name))
      and p_payload=notification_private.supplier_alias_payload(a.id,a.supplier_name)
      and notification_private.supplier_alias_policy_steady(s.context))
$$;

create function notification_private.supplier_alias_can_resolve(p_subject text,p_key text) returns boolean
language sql stable set search_path=pg_catalog,public as $$
  select exists(select 1 from public.business_partner_supplier_aliases a
    cross join lateral notification_private.supplier_alias_latest_audit(a.id) e
    join public.business_partner_supplier_alias_audit_logs seen on seen.supplier_alias_id=a.id
      and seen.id=case when p_key ~ '^supplier-alias:[1-9][0-9]{0,15}:[1-9][0-9]{0,15}$'
        then split_part(p_key,':',3)::bigint end
    where a.id=case when p_subject ~ '^[1-9][0-9]{0,15}$' then p_subject::bigint end
      and p_key=notification_private.supplier_alias_key(a.id,seen.id)
      and seen.action in ('candidate_created','candidate_reactivated','candidate_reopened')
      and e.id>seen.id and a.status=e.after_snapshot->>'status'
      and e.after_snapshot->>'id'=a.id::text and e.after_snapshot->>'normalized_name'=a.normalized_name
      and ((a.status in ('linked','ignored','archived') and e.action in
        ('candidate_linked_new_partner','candidate_linked_existing_partner','candidate_ignored','candidate_archived'))
        or (a.status='pending' and e.action in ('candidate_reactivated','candidate_reopened'))))
$$;

create function public.supplier_alias_notification_sync_v1(p_alias bigint,p_generation bigint,p_event bigint default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public set lock_timeout='400ms' as $$
declare s notification_private.supplier_alias_work;
  c notification_private.supplier_alias_capture;
  a public.business_partner_supplier_aliases; k text; payload jsonb; result jsonb;
  t constant text := 'partner.supplier_registration_pending';
begin
  if p_alias is null or p_alias<1 or p_generation is null or p_generation<1 then
    return jsonb_build_object('status','obsolete');
  end if;
  select * into a from public.business_partner_supplier_aliases where id=p_alias for share nowait;
  if not found then return jsonb_build_object('status','obsolete'); end if;
  k:=notification_private.supplier_alias_key(p_alias,p_generation);
  if p_event is not null then
    return public.notification_resolve_v1(p_event,t,k,'supplier_alias_no_longer_pending',null);
  end if;
  if a.status<>'pending' or a.business_partner_id is not null
    or (notification_private.supplier_alias_latest_audit(p_alias)).id is distinct from p_generation then
    return jsonb_build_object('status','obsolete');
  end if;
  select * into c from notification_private.supplier_alias_capture where alias_id=p_alias and generation=p_generation;
  if c.unknown then return jsonb_build_object('status','unknown','reason','occurrence_context_unavailable'); end if;
  if c.generation is not null and not exists(select 1 from notification_private.supplier_alias_work
    where alias_id=p_alias and generation=p_generation) then
    insert into notification_private.supplier_alias_work(alias_id,generation,generation_xmin,active,occurred_at,context,completed)
    values(p_alias,p_generation,c.generation_xmin,true,case when c.reopen then c.occurred_at end,
      case when c.reopen then c.context end,c.reopen and (c.context->>'eligible'='false') is true)
    on conflict(alias_id) do update set generation=excluded.generation,active=true,occurred_at=excluded.occurred_at,
      generation_xmin=excluded.generation_xmin,log_id=null,context=excluded.context,completed=excluded.completed
    where supplier_alias_work.generation<excluded.generation;
  end if;
  perform notification_private.supplier_alias_materialize_use(p_alias,p_generation);
  select * into s from notification_private.supplier_alias_work where alias_id=p_alias and generation=p_generation for update nowait;
  if not found then return jsonb_build_object('status','unknown','reason','generation_unavailable'); end if;
  if not s.active or s.completed then return jsonb_build_object('status','obsolete'); end if;
  if s.occurred_at is null then
    if not notification_private.supplier_alias_first_receipt_proven(p_alias,p_generation,null,a.normalized_name) then
      return jsonb_build_object('status','unknown','reason','receipt_evidence_unavailable');
    end if;
    return jsonb_build_object('status','obsolete');
  end if;
  if s.context is null then return jsonb_build_object('status','unknown','reason','occurrence_context_unavailable'); end if;
  perform 1 from notification_private.policies where type_code=t for share nowait;
  if not notification_private.supplier_alias_policy_steady(s.context) then
    update notification_private.supplier_alias_work set completed=true where alias_id=p_alias and generation=p_generation;
    return jsonb_build_object('status','disabled');
  end if;
  payload:=notification_private.supplier_alias_payload(a.id,a.supplier_name);
  if exists(select 1 from notification_private.notifications n where n.type_code=t and n.subject_id=p_alias::text
            and n.status='open' and n.dedupe_key<>k) then return jsonb_build_object('status','busy'); end if;
  if not pg_try_advisory_xact_lock(20261126,1) then return jsonb_build_object('status','busy'); end if;
  result:=public.notification_upsert_v2(t,k,payload,s.occurred_at);
  if result->>'status'='obsolete' and s.log_id is not null then
    return jsonb_build_object('status','unknown','reason','current_receipt_unproven');
  end if;
  if result->>'status' in ('created','observed') then
    update notification_private.supplier_alias_work set completed=true where alias_id=p_alias and generation=p_generation;
  end if;
  return result;
exception when lock_not_available then
  return jsonb_build_object('status','busy');
end $$;

create function public.supplier_alias_notification_candidates_v1(
  p_after_alias bigint,p_after_event bigint,p_alias bigint default null
) returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  with alias_page as materialized (
    select id as alias_id from public.business_partner_supplier_aliases
    where id>p_after_alias and (p_alias is null or id=p_alias) order by id limit 16
  ), state_page as materialized (
    select p.alias_id,greatest(s.generation,c.generation) as generation,s.occurred_at as work_at,
      c.occurred_at as capture_at,c.unknown,coalesce(s.active and not s.completed,false) as pending,
      s.generation as work_generation,c.generation as capture_generation,
      a.normalized_name,e.id as audit_id,
      coalesce(e.action in ('candidate_created','candidate_reactivated','candidate_reopened')
        and e.after_snapshot->>'status'='pending' and e.after_snapshot->>'id'=a.id::text
        and e.after_snapshot->>'normalized_name'=a.normalized_name,false) as pending_audit
    from alias_page p join public.business_partner_supplier_aliases a on a.id=p.alias_id and a.status='pending'
    left join notification_private.supplier_alias_work s on s.alias_id=p.alias_id
    left join notification_private.supplier_alias_capture c on c.alias_id=p.alias_id
    left join lateral notification_private.supplier_alias_latest_audit(a.id) e on true
  ), ready as materialized (
    select s.*,exists(select 1 from notification_private.supplier_alias_use_proof p
      where p.alias_id=s.alias_id and p.generation=s.generation limit 1 offset 0) as has_proof
    from state_page s
  ), opens as materialized (
    select s.alias_id,s.generation,null::bigint event_id from ready s
    where s.generation=s.audit_id and (s.pending or s.work_generation is distinct from s.generation)
      and (s.unknown or s.capture_at is not null or (s.work_generation=s.generation and s.work_at is not null) or s.has_proof)
    order by s.alias_id limit 2
  ), diagnostics as materialized (
    select s.alias_id,s.audit_id as generation,'unknown'::text as status,
      case when s.generation is distinct from s.audit_id then 'generation_unavailable'
        else 'receipt_evidence_unavailable' end as reason
    from ready s
    where s.pending_audit and s.audit_id>notification_private.supplier_alias_audit_floor()
      and case when s.generation is distinct from s.audit_id then true
        when s.pending and s.work_at is null and s.capture_at is null and not s.has_proof then
          not notification_private.supplier_alias_first_receipt_proven(s.alias_id,s.generation,null,s.normalized_name)
        else false end
    order by s.alias_id limit 2
  ), open_page as materialized (
    select n.subject_id,n.dedupe_key,n.id event_id
    from notification_private.notifications n
    where n.type_code='partner.supplier_registration_pending' and n.status='open' and n.id>p_after_event
      and n.dedupe_key ~ '^supplier-alias:[1-9][0-9]{0,15}:[1-9][0-9]{0,15}$'
      and (p_alias is null or n.subject_id=p_alias::text)
    order by n.id limit 2
  ), closures as (
    select split_part(n.dedupe_key,':',2)::bigint alias_id,split_part(n.dedupe_key,':',3)::bigint generation,n.event_id
    from open_page n where notification_private.supplier_alias_can_resolve(n.subject_id,n.dedupe_key)
  )
  select jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(x) order by x.event_id nulls last,x.alias_id)
    from (select * from closures union all select * from opens) x),'[]'::jsonb),
    'diagnostics',coalesce((select jsonb_agg(to_jsonb(d) order by d.alias_id) from diagnostics d),'[]'::jsonb),
    'afterAlias',coalesce(least((select max(alias_id) from opens having count(*)=2),
      (select max(alias_id) from diagnostics having count(*)=2)),(select max(alias_id) from alias_page),0),
    'afterEvent',coalesce((select max(event_id) from open_page),0))
$$;

do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('public.business_partner_review_supplier_alias_v4(bigint,text,bigint,text,text,text,text,text,integer,bigint,bigint,text,text,text,bigint,integer[])',
      $old$  return jsonb_build_object('status', 'reviewed', 'partnerId', v_partner_id, 'inventoryLinkedCount', v_inventory_count);$old$,
      $new$  if p_action='reopen' then
    perform notification_private.supplier_alias_observe_transition(p_alias_id,(notification_private.supplier_alias_latest_audit(p_alias_id)).id,true);
  end if;
  return jsonb_build_object('status', 'reviewed', 'partnerId', v_partner_id, 'inventoryLinkedCount', v_inventory_count);$new$),
    ('public.notification_policy_update_v1(bigint,text,integer,jsonb)',
      $old$  v_rules := notification_private.normalize_rules(p_policy -> 'rules');$old$,
      $new$  if p_type_code='partner.supplier_registration_pending' and p_policy->>'pushEnabled'='true' then
    return jsonb_build_object('status','invalid_input');
  end if;
  v_rules := notification_private.normalize_rules(p_policy -> 'rules');$new$),
    ('notification_private.enqueue_push_deliveries()',
      $old$where notification_private.can_push(t.access_roles,$old$,
      $new$where n.type_code<>'partner.supplier_registration_pending' and notification_private.can_push(t.access_roles,$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)',
      $old$    v_reason := case$old$,
      $new$    v_reason := case
      when g.type_code='partner.supplier_registration_pending' then 'not_allowed'$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$  v_severity := coalesce(p_payload ->> 'severity', v_type.default_severity);$old$,
      $new$  v_severity := coalesce(p_payload ->> 'severity', v_type.default_severity);
  if p_type_code='partner.supplier_registration_pending' then
    perform 1 from public.business_partner_supplier_aliases as source
    where source.id=case when p_payload->>'subjectId' ~ '^[1-9][0-9]{0,15}$' then (p_payload->>'subjectId')::bigint end
    for share nowait;
    perform 1 from notification_private.supplier_alias_work as source
    where source.alias_id=case when p_payload->>'subjectId' ~ '^[1-9][0-9]{0,15}$' then (p_payload->>'subjectId')::bigint end
    for update nowait;
    perform 1 from notification_private.policies p where p.type_code=p_type_code for share nowait;
    if not notification_private.supplier_alias_can_write(p_dedupe_key,p_payload,p_occurred_at) then
      return jsonb_build_object('status','obsolete');
    end if;
    if exists(select 1 from notification_private.supplier_alias_work s
      join public.business_partner_supplier_aliases a on a.id=s.alias_id
      where s.alias_id=(p_payload->>'subjectId')::bigint and s.log_id is not null
        and not notification_private.supplier_alias_first_receipt_proven(s.alias_id,s.generation,s.log_id,a.normalized_name)) then
      return jsonb_build_object('status','unknown','reason','first_receipt_unproven');
    end if;
    if exists(select 1 from notification_private.notifications n
      where n.type_code=p_type_code and n.subject_id=p_payload->>'subjectId' and
        (n.dedupe_key=p_dedupe_key and n.status='resolved' or n.dedupe_key<>p_dedupe_key and n.status='open')) then
      return jsonb_build_object('status','obsolete');
    end if;
  end if;$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$  get diagnostics v_count = row_count;$old$,
      $new$  get diagnostics v_count = row_count;
  if p_type_code='partner.supplier_registration_pending' then
    update notification_private.supplier_alias_work set completed=true
      where alias_id=(p_payload->>'subjectId')::bigint and active
        and notification_private.supplier_alias_key(alias_id,generation)=p_dedupe_key;
  end if;$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$and (p_type_code<>'ledger.inventory_projection_failed'$old$,
      $new$and (p_type_code<>'partner.supplier_registration_pending' or exists(
      select 1 from notification_private.supplier_alias_work s
      where s.alias_id=case when p_type_code='partner.supplier_registration_pending'
        then (p_payload->>'subjectId')::bigint end and s.active
        and notification_private.supplier_alias_key(s.alias_id,s.generation)=p_dedupe_key
        and (s.context->'recipients') ? a.id::text))
    and (p_type_code<>'ledger.inventory_projection_failed'$new$),
    ('public.notification_resolve_v1(bigint,text,text,text,jsonb)',
      $old$  update notification_private.notifications set status = 'resolved',$old$,
      $new$  if p_type_code='partner.supplier_registration_pending' and
    (p_reason<>'supplier_alias_no_longer_pending' or p_evidence is not null
      or not notification_private.supplier_alias_can_resolve(v_row.subject_id,p_dedupe_key)) then
    return jsonb_build_object('status','obsolete');
  end if;
  update notification_private.notifications set status = 'resolved',$new$)
  ) p(signature,anchor,replacement) loop
    definition:=replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,''))<>length(change.anchor) then
      raise exception 'Unexpected supplier notification baseline: %',change.signature;
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

revoke all on function notification_private.supplier_alias_policy_context(),
  notification_private.supplier_alias_policy_steady(jsonb),notification_private.supplier_alias_key(bigint,bigint),
  notification_private.supplier_alias_latest_audit(bigint),notification_private.supplier_alias_observe_transition(bigint,bigint,boolean),
  notification_private.supplier_alias_audit_floor(),
  notification_private.supplier_alias_audit_trigger(),notification_private.supplier_alias_materialize_use(bigint,bigint),
  notification_private.supplier_alias_receipt_evidence(bigint,text,boolean,boolean,boolean),
  notification_private.supplier_alias_first_receipt_proven(bigint,bigint,bigint,text),
  notification_private.supplier_alias_current_receipt(bigint,bigint,bigint,text),
  notification_private.supplier_alias_inventory_use_trigger(),notification_private.supplier_alias_payload(bigint,text),
  notification_private.supplier_alias_can_write(text,jsonb,timestamptz),notification_private.supplier_alias_can_resolve(text,text)
  from public,anon,authenticated,service_role;
revoke all on function public.supplier_alias_notification_sync_v1(bigint,bigint,bigint),
  public.supplier_alias_notification_candidates_v1(bigint,bigint,bigint) from public,anon,authenticated;
grant execute on function public.supplier_alias_notification_sync_v1(bigint,bigint,bigint),
  public.supplier_alias_notification_candidates_v1(bigint,bigint,bigint) to service_role;
commit;
