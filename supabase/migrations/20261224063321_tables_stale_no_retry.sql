-- BABA-TABLE-AUTO-NORMAL-FIX. NOT APPLIED: production apply needs separate approval.
--
-- 2026-12-23 21:02-21:07 ICT: one tables_observe_payments_v1 call was correctly refused as stale
-- (a receipt changed between the context read and the observe call), but the refusal used SQLSTATE
-- 40001. PostgREST treats 40001 as a transient serialization failure and re-runs the same request
-- with the same outdated snapshot, which can never succeed: 292 transactions for one call.
--
-- Only the SQLSTATE of our own stale/conflict refusals changes, 40001 -> PT409 (PostgREST: HTTP 409,
-- not retried). Checks, messages, locks, timeouts, atomic rollback, signatures, volatility, SECURITY
-- DEFINER, search_path, owner and ACL are unchanged. A genuine PostgreSQL 40001 is still 40001.
-- Deploy the app first: it accepts both codes, the previous app maps only 40001 to CLEANING_STALE.
begin;
set local lock_timeout = '5s';

-- The bodies below are the production bodies of 2026-12-24 with only the SQLSTATE replaced.
-- Refuse to overwrite anything else (line endings are ignored).
do $$ declare f record; begin
 for f in select * from (values
  ('table_operations_private.auto_context_v1(text,date,uuid)','7df46c6e6f3061cd856a0982e18db3e2'),
  ('table_operations_private.observe_payments_v1(text,date,uuid,jsonb,jsonb,jsonb)','ac3f45a09395a87e751e27fdeaee2aa7'),
  ('table_operations_private.context_v1(text,date)','35babb01204b80a2aa4398fbb2750800'),
  ('table_operations_private.confirm_v1(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb)','481237e12f9888edb99ae09c3b5acaab')) v(signature,body_md5) loop
  if to_regprocedure(f.signature) is null or (select md5(replace(p.prosrc,E'\r\n',E'\n')) from pg_proc p
    where p.oid=to_regprocedure(f.signature)) is distinct from f.body_md5 then
   raise exception 'tables_stale_no_retry_source_mismatch: %',f.signature;end if;
 end loop;
end $$;

create or replace function table_operations_private.auto_context_v1(p_scope text,p_day date,p_activation uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare cfg table_operations_private.auto_config%rowtype; snap jsonb; receipts jsonb;
 keys jsonb:='{}'; cleaned jsonb:='[]'; observations jsonb:='{}'; review jsonb; c record; e jsonb; o record;
 fresh boolean; manual boolean; at_time timestamptz:=statement_timestamp();
begin
 select * into cfg from table_operations_private.auto_config where singleton;
 if cfg.enabled is distinct from true or cfg.activation_key is distinct from p_activation then
  return jsonb_build_object('enabled',false);end if;
 if (select count(*) from pg_trigger where tgname in('tables_auto_order_invalidation',
  'tables_auto_receipt_invalidation','tables_auto_line_invalidation') and tgenabled='O')<>3 then
  return jsonb_build_object('enabled',false);end if;
 if p_scope is null or p_scope !~ '^[a-f0-9]{64}:[a-zA-Z0-9-]+$'
  or p_day is distinct from public.store_business_date_for_timestamp_v1(at_time)::date then
  raise exception 'auto_normal_stale' using errcode='PT409';end if;
 manual:=coalesce((select enabled from table_operations_private.config where singleton),false);
 snap:=pos_open_orders_private.read_v1(p_scope,p_day);
 receipts:=table_operations_private.receipts_v1(p_scope,p_day);
 select exists(select 1 from pos_open_orders_private.sync_state where scope=p_scope and business_date=p_day
  and last_error_code is null and last_success_at between at_time-interval '10 minutes' and at_time)
  and not exists(select 1 from pos_open_orders_private.runs where scope=p_scope and status='collecting' and lease_until>at_time) into fresh;
 if fresh then
  for c in select table_id from table_operations_private.catalog where branch_id=split_part(p_scope,':',2) loop
   e:=table_operations_private.auto_evidence_v1(p_scope,p_day,c.table_id);
   if e is not null then
    keys:=keys||jsonb_build_object(c.table_id::text,e);
    if manual and exists(select 1 from table_operations_private.cleaning_events x
     where scope=p_scope and business_date=p_day and table_id=c.table_id and evidence_key=e->>'evidenceKey'
     and not exists(select 1 from table_operations_private.invalidations i where i.event_id=x.id)) then
     cleaned:=cleaned||jsonb_build_array(c.table_id);end if;
    select x.first_verified_at into o from table_operations_private.payment_observations x
     where x.scope=p_scope and x.business_date=p_day and x.table_id=c.table_id and x.generation=cfg.generation
      and x.evidence_key=e->>'autoKey' and x.receipt_id=(e->>'receiptId')::bigint
      and not exists(select 1 from table_operations_private.auto_invalidations i where i.event_id=x.id);
    if found and o.first_verified_at<=at_time then
     observations:=observations||jsonb_build_object(c.table_id::text,jsonb_build_object(
      'receiptId',e->'receiptId','firstVerifiedAt',o.first_verified_at,
      'expiresAt',o.first_verified_at+interval '30 minutes','expired',at_time>=o.first_verified_at+interval '30 minutes'));
    end if;
   end if;
  end loop;
 end if;
 select coalesce(jsonb_agg(distinct x.table_id),'[]') into review
  from table_operations_private.payment_observations x where x.scope=p_scope and x.business_date=p_day
   and x.generation=cfg.generation and not (keys ? x.table_id::text);
 return jsonb_build_object('enabled',true,'manualEnabled',manual,'serverNow',at_time,
  'snapshot',snap,'receipts',receipts,'keys',keys,'cleanedTableIds',cleaned,'observations',observations,'reviewTableIds',review);
end $$;

create or replace function table_operations_private.observe_payments_v1(p_scope text,p_day date,p_activation uuid,
 p_tables jsonb,p_snapshot jsonb,p_receipts jsonb) returns jsonb
language plpgsql security definer set search_path='' set lock_timeout='150ms' set statement_timeout='2s' as $$
declare cfg table_operations_private.auto_config%rowtype; c jsonb; e jsonb; ctx jsonb; n integer:=0;
begin
 if jsonb_typeof(p_tables) is distinct from 'array' or jsonb_array_length(p_tables)>27
  or p_snapshot is null or p_receipts is null then raise exception 'auto_normal_invalid' using errcode='22023';end if;
 if not exists(select 1 from table_operations_private.auto_config where singleton and enabled and activation_key=p_activation) then
  return jsonb_build_object('saved',0,'enabled',false);end if;
 perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:'||p_scope,0));
 lock table public.pos_sales_receipts in share mode;
 lock table public.pos_sales_receipt_lines in share mode;
 select * into cfg from table_operations_private.auto_config where singleton and enabled and activation_key=p_activation for share;
 if not found then return jsonb_build_object('saved',0,'enabled',false);end if;
 ctx:=table_operations_private.auto_context_v1(p_scope,p_day,p_activation);
 if ctx->'snapshot' is distinct from p_snapshot or ctx->'receipts' is distinct from p_receipts then
  raise exception 'auto_normal_stale' using errcode='PT409';end if;
 for c in select value from jsonb_array_elements(p_tables) loop
  -- Cast through jsonb intentionally: reject missing, mismatched and stale evidence.
  e:=ctx->'keys'->(c->>'tableId');
  if e is null or e->>'autoKey' is distinct from c->>'autoKey'
   or e->'receiptId' is distinct from c->'receiptId' then raise exception 'auto_normal_stale' using errcode='PT409';end if;
  insert into table_operations_private.payment_observations(scope,business_date,table_id,receipt_id,evidence_key,order_epoch,generation)
   values(p_scope,p_day,(c->>'tableId')::uuid,(e->>'receiptId')::bigint,e->>'autoKey',e->'orderEpoch',cfg.generation)
   on conflict(scope,business_date,table_id,generation,evidence_key) do nothing;
  if found then n:=n+1;end if;
 end loop;
 return jsonb_build_object('saved',n,'enabled',true);
end $$;

create or replace function table_operations_private.context_v1(p_scope text,p_day date) returns jsonb
language plpgsql stable security definer set search_path='' set lock_timeout='3s' as $$
declare snap jsonb; receipts jsonb; keys jsonb:='{}'; cleaned jsonb:='[]'; c record; e jsonb; fresh boolean;
begin
 if (select enabled from table_operations_private.config where singleton) is distinct from true then return jsonb_build_object('enabled',false);end if;
 if p_scope is null or p_scope !~ '^[a-f0-9]{64}:[a-zA-Z0-9-]+$' or p_day is distinct from public.store_business_date_for_timestamp_v1(statement_timestamp())::date then
  raise exception 'cleaning_stale' using errcode='PT409';end if;
 snap:=pos_open_orders_private.read_v1(p_scope,p_day);
 receipts:=table_operations_private.receipts_v1(p_scope,p_day);
 select exists(select 1 from pos_open_orders_private.sync_state where scope=p_scope and business_date=p_day and last_error_code is null
  and last_success_at between statement_timestamp()-interval '10 minutes' and statement_timestamp())
  and not exists(select 1 from pos_open_orders_private.runs where scope=p_scope and status='collecting' and lease_until>statement_timestamp()) into fresh;
 if fresh then
  for c in select table_id from table_operations_private.catalog where branch_id=split_part(p_scope,':',2) loop
   e:=table_operations_private.evidence_v1(p_scope,p_day,c.table_id);
   if e is not null then
    keys:=keys||jsonb_build_object(c.table_id::text,jsonb_build_object('receiptId',e->'receiptId','evidenceKey',e->'evidenceKey'));
    if exists(select 1 from table_operations_private.cleaning_events x where scope=p_scope and table_id=c.table_id and business_date=p_day and evidence_key=e->>'evidenceKey'
      and not exists(select 1 from table_operations_private.invalidations i where i.event_id=x.id)) then
     cleaned:=cleaned||jsonb_build_array(c.table_id);end if;
   end if;
  end loop;
 end if;
 return jsonb_build_object('enabled',true,'snapshot',snap,'receipts',receipts,'keys',keys,'cleanedTableIds',cleaned);
end $$;

create or replace function table_operations_private.confirm_v1(p_scope text,p_day date,p_table uuid,p_actor bigint,p_request uuid,
 p_receipt bigint,p_key text,p_snapshot jsonb,p_receipts jsonb) returns jsonb
language plpgsql security definer set search_path='' set lock_timeout='3s' as $$
declare e jsonb; prior table_operations_private.cleaning_events%rowtype; v_id bigint;
begin
 if p_request is null or p_key is null or p_snapshot is null or jsonb_typeof(p_receipts) is distinct from 'array' then
  raise exception 'cleaning_invalid' using errcode='22023';end if;
 -- Disabled requests must fail before contending with POS writers.
 if (select enabled from table_operations_private.config where singleton) is distinct from true then raise exception 'cleaning_disabled' using errcode='55000';end if;
 -- Same order as the collector: scope advisory lock, then receipt share lock.
 perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:'||p_scope,0));
 lock table public.pos_sales_receipts in share mode;
 lock table public.pos_sales_receipt_lines in share mode;
 perform 1 from public.users where id=p_actor and is_active=true and app_login_enabled=true
  and role in('master','owner','manager','leader','staff') for share;
 if not found then raise exception 'cleaning_forbidden' using errcode='42501';end if;
 -- Serialize a committed OFF boundary with in-flight confirmations, using only this
 -- private row. No config lock is acquired by normal POS invalidation hooks or GETs.
 perform 1 from table_operations_private.config where singleton and enabled for share;
 if not found then raise exception 'cleaning_disabled' using errcode='55000';end if;
 if p_scope is null or p_scope !~ '^[a-f0-9]{64}:[a-zA-Z0-9-]+$' or p_day is distinct from public.store_business_date_for_timestamp_v1(clock_timestamp())::date
  or exists(select 1 from pos_open_orders_private.runs where scope=p_scope and status='collecting' and lease_until>clock_timestamp())
  or not exists(select 1 from pos_open_orders_private.sync_state where scope=p_scope and business_date=p_day and last_error_code is null
     and last_success_at between clock_timestamp()-interval '10 minutes' and clock_timestamp()) then raise exception 'cleaning_stale' using errcode='PT409';end if;
 if pos_open_orders_private.read_v1(p_scope,p_day) is distinct from p_snapshot or table_operations_private.receipts_v1(p_scope,p_day) is distinct from p_receipts then
  raise exception 'cleaning_stale' using errcode='PT409';end if;
 e:=table_operations_private.evidence_v1(p_scope,p_day,p_table);
 if e is null or (e->>'receiptId')::bigint is distinct from p_receipt or e->>'evidenceKey' is distinct from p_key then
  raise exception 'cleaning_stale' using errcode='PT409';end if;
 select * into prior from table_operations_private.cleaning_events where request_id=p_request;
 if found then
  if prior.scope<>p_scope or prior.table_id<>p_table or prior.staff_user_id<>p_actor or prior.business_date<>p_day
    or prior.receipt_id<>p_receipt or prior.evidence_key<>p_key then raise exception 'cleaning_request_conflict' using errcode='PT409';end if;
  return jsonb_build_object('eventId',prior.id,'saved',true);
 end if;
 select id into v_id from table_operations_private.cleaning_events where scope=p_scope and table_id=p_table and business_date=p_day and evidence_key=p_key;
 if v_id is null then
  insert into table_operations_private.cleaning_events(request_id,staff_user_id,scope,table_id,business_date,receipt_id,evidence_key,order_epoch)
   values(p_request,p_actor,p_scope,p_table,p_day,p_receipt,p_key,e->'orderEpoch') returning id into v_id;
 end if;
 return jsonb_build_object('eventId',v_id,'saved',true);
end $$;

do $$ declare f record; begin
 for f in select * from (values
  ('table_operations_private.auto_context_v1(text,date,uuid)','d633c7649e4f3a31cff7a67b9aa766d1'),
  ('table_operations_private.observe_payments_v1(text,date,uuid,jsonb,jsonb,jsonb)','a7088e461d7cecfa2ec9e3b59ea9b826'),
  ('table_operations_private.context_v1(text,date)','9efa4ad22bb9ff93e35d7390900db968'),
  ('table_operations_private.confirm_v1(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb)','740581c29efd00d9304f7d7f131de6f1')) v(signature,body_md5) loop
  if not exists(select 1 from pg_proc p where p.oid=to_regprocedure(f.signature)
    and md5(replace(p.prosrc,E'\r\n',E'\n'))=f.body_md5 and p.prosecdef
    and p.proconfig @> array['search_path=""']
    and has_function_privilege('service_role',p.oid,'EXECUTE')
    and not has_function_privilege('anon',p.oid,'EXECUTE')
    and not has_function_privilege('authenticated',p.oid,'EXECUTE')) then
   raise exception 'tables_stale_no_retry_postcheck_failed: %',f.signature;end if;
 end loop;
end $$;
commit;
