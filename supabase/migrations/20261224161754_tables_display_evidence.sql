-- BABA-TABLE-HOME-01-PARTIAL-FIX. NOT APPLIED: production apply needs separate approval.
--
-- 2026-12-24 22:47 ICT: a board read during a running POS collection showed every paid table as
-- unknown. The contexts withhold all execution keys while a collection runs (correct), but the app
-- had no other DB evidence, so "no permission right now" was displayed as "payment uncertain".
-- For the same reason a payment merged in POS without a link before payment ("BAR6, 8", correctly
-- not cleanable) stayed unknown all day.
--
-- Adds ONE response field, `display`, to the two existing contexts:
--   keys/cleanedTableIds/observations  = execution contract. Unchanged, still empty while collecting.
--   display.{receipts,cleanedTableIds,observations,reviewTableIds,collecting} = what may be SHOWN.
-- `display` holds receipt ids only, never evidenceKey/autoKey, so it cannot confirm a cleaning or
-- save an observation. It is empty on a failed, outdated (10 minutes) or other-day collection.
-- evidence_v1, auto_evidence_v1, confirm_v1, observe_payments_v1, triggers, tables, public RPC names,
-- arguments and grants are not touched. The previous app ignores the field; the new app without this
-- migration keeps the previous conservative board. Either order of deployment is safe.
begin;
set local lock_timeout = '5s';

-- Refuse to overwrite anything but the production bodies of 20261224063321 (line endings ignored).
do $$ declare f record; begin
 if to_regprocedure('pos_open_orders_private.merge_table_tokens_v1(text)') is null
  or to_regprocedure('table_operations_private.merge_link_receipt_v1(text,date,bigint,text)') is null then
  raise exception 'tables_display_evidence_dependency_missing';end if;
 for f in select * from (values
  ('table_operations_private.auto_context_v1(text,date,uuid)','d633c7649e4f3a31cff7a67b9aa766d1'),
  ('table_operations_private.context_v1(text,date)','9efa4ad22bb9ff93e35d7390900db968')) v(signature,body_md5) loop
  if to_regprocedure(f.signature) is null or (select md5(replace(p.prosrc,E'\r\n',E'\n')) from pg_proc p
    where p.oid=to_regprocedure(f.signature)) is distinct from f.body_md5 then
   raise exception 'tables_display_evidence_source_mismatch: %',f.signature;end if;
 end loop;
end $$;

-- DISPLAY ONLY. Tables whose latest payment is proven although evidence_v1 refuses a key because of a
-- proof-only merge (closed by its target's single paid receipt, never linked before payment).
-- Same refusals as evidence_v1 except that membership itself; every membership must be proven, and
-- where evidence_v1 has an exception (superseded quarantine) this has none. Returns
-- {tableId:{receiptId,merged:true}}; costs one lookup on a day without such a merge.
create function table_operations_private.merged_payment_display_v1(p_scope text,p_day date) returns jsonb
language plpgsql stable set search_path='' as $$
declare result jsonb:='{}'; c record; r public.pos_sales_receipts%rowtype; v_order text; v_branch text:=split_part(p_scope,':',2);
begin
 if not exists(select 1 from pos_open_orders_private.orders o where o.scope=p_scope and o.business_date=p_day
  and o.closure_merged_into_order_id is not null and o.merge_target_order_id is distinct from o.closure_merged_into_order_id) then
  return result;end if;
 -- Only tables such a merge touches: a member's own table or a table its receipt names.
 for c in select k.table_id,k.table_name from table_operations_private.catalog k where k.branch_id=v_branch
   and exists(select 1 from pos_open_orders_private.orders o left join public.pos_sales_receipts x on x.id=o.closure_receipt_id
    where o.scope=p_scope and o.business_date=p_day and o.closure_merged_into_order_id is not null
     and o.merge_target_order_id is distinct from o.closure_merged_into_order_id
     and exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(o.table_name)
       ||pos_open_orders_private.merge_table_tokens_v1(x.raw_json->>'TableName')) t where lower(t)=lower(k.table_name))) loop
  select * into r from public.pos_sales_receipts x where x.source='cukcuk' and x.branch_id=v_branch and x.business_date=p_day
   and x.payment_status=3 and x.is_canceled=false
   and exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(x.raw_json->>'TableName')) t where lower(t)=lower(c.table_name))
   order by x.ref_date desc nulls last,x.id desc limit 1;
  v_order:=lower(nullif(btrim(r.raw_json->>'OrderId'),''));
  if r.id is null or v_order is null or r.ref_date is null or r.ref_date>statement_timestamp()
   or r.final_amount is null or r.final_amount<0
   or public.store_business_date_for_timestamp_v1(r.ref_date)::date<>p_day then continue;end if;
  -- A composite TableName counts only when every part is a catalog table and all parts but at most
  -- one (the surviving order's own) are tables of orders this very receipt closed into its order.
  if cardinality(pos_open_orders_private.merge_table_tokens_v1(r.raw_json->>'TableName'))>1 and (
    exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(r.raw_json->>'TableName')) t
     where not exists(select 1 from table_operations_private.catalog k where k.branch_id=v_branch and lower(k.table_name)=lower(t)))
    or (select count(*) from unnest(pos_open_orders_private.merge_table_tokens_v1(r.raw_json->>'TableName')) t
     where not exists(select 1 from pos_open_orders_private.orders m where m.scope=p_scope and m.business_date=p_day
      and m.closure_receipt_id=r.id and lower(m.closure_merged_into_order_id)=v_order and lower(btrim(m.table_name))=lower(t)))>1) then
   continue;end if;
  -- Every merge into this receipt's order is closed by this receipt; none is pending.
  if exists(select 1 from pos_open_orders_private.orders m where m.scope=p_scope and m.business_date=p_day
    and (lower(m.closure_merged_into_order_id)=v_order or lower(m.merge_target_order_id)=v_order)
    and m.closure_receipt_id is distinct from r.id) then continue;end if;
  -- Every merged order of this table or receipt was settled by a valid receipt of its target, and
  -- one that was settled elsewhere was settled no later than this payment.
  if exists(select 1 from pos_open_orders_private.orders m where m.scope=p_scope and m.business_date=p_day
    and m.closure_merged_into_order_id is not null and (m.closure_receipt_id=r.id
     or exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(m.table_name)) t where lower(t)=lower(c.table_name)))
    and (m.quarantined_at is not null or not exists(select 1 from public.pos_sales_receipts x where x.id=m.closure_receipt_id
     and x.source='cukcuk' and x.branch_id=v_branch and x.business_date=p_day
     and lower(btrim(x.raw_json->>'OrderId'))=lower(m.closure_merged_into_order_id)
     and x.payment_status=3 and x.is_canceled=false and x.ref_date>=m.order_date and x.ref_date<=r.ref_date))) then continue;end if;
  -- Unresolved or duplicate active receipts of this table or order (evidence_v1).
  if exists(select 1 from public.pos_sales_receipts x where x.source='cukcuk' and x.branch_id=v_branch
   and x.business_date between p_day and p_day+1 and x.is_canceled is not true and (x.payment_status is null or x.payment_status not in(4,5))
   and (lower(btrim(x.raw_json->>'OrderId'))=v_order
    or exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(x.raw_json->>'TableName')) t where lower(t)=lower(c.table_name)))
   and (x.payment_status is distinct from 3 or x.is_canceled is distinct from false or nullif(btrim(x.raw_json->>'OrderId'),'') is null
    or (select count(*) from public.pos_sales_receipts y where y.source='cukcuk' and y.branch_id=v_branch
       and y.business_date between p_day and p_day+1 and lower(btrim(y.raw_json->>'OrderId'))=lower(btrim(x.raw_json->>'OrderId'))
       and y.is_canceled is not true and (y.payment_status is null or y.payment_status not in(4,5)))<>1)) then continue;end if;
  -- A newer canceled receipt never revives this older payment (auto_evidence_v1).
  if exists(select 1 from public.pos_sales_receipts x where x.source='cukcuk' and x.branch_id=v_branch and x.business_date=p_day
   and (x.is_canceled or x.payment_status in(4,5)) and (x.ref_date,x.id)>(r.ref_date,r.id)
   and exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(x.raw_json->>'TableName')) t where lower(t)=lower(c.table_name))) then
   continue;end if;
  -- Any other order at this table without its own valid payment: open, unconverted or quarantined.
  if exists(select 1 from pos_open_orders_private.orders o where o.scope=p_scope and o.business_date=p_day
   and exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(o.table_name)) t where lower(t)=lower(c.table_name))
   and o.status is distinct from 5 and o.closure_merged_into_order_id is null
   and not exists(select 1 from public.pos_sales_receipts x where x.source='cukcuk' and x.branch_id=v_branch
    and x.business_date between p_day and p_day+1 and lower(btrim(x.raw_json->>'OrderId'))=lower(o.order_id)
    and x.payment_status=3 and x.is_canceled=false and x.ref_date>=o.order_date)) then continue;end if;
  result:=result||jsonb_build_object(c.table_id::text,jsonb_build_object('receiptId',r.id,'merged',true));
 end loop;
 return result;
end $$;
revoke all on function table_operations_private.merged_payment_display_v1(text,date) from public,anon,authenticated,service_role;

create or replace function table_operations_private.auto_context_v1(p_scope text,p_day date,p_activation uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare cfg table_operations_private.auto_config%rowtype; snap jsonb; receipts jsonb;
 keys jsonb:='{}'; cleaned jsonb:='[]'; observations jsonb:='{}'; review jsonb; c record; e jsonb; o record;
 display jsonb; shown jsonb:='{}'; shown_review jsonb; verified boolean; collecting boolean; manual boolean; at_time timestamptz:=statement_timestamp();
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
  and last_error_code is null and last_success_at between at_time-interval '10 minutes' and at_time) into verified;
 collecting:=exists(select 1 from pos_open_orders_private.runs where scope=p_scope and status='collecting' and lease_until>at_time);
 -- One evidence calculation per table serves both contracts below.
 if verified then
  for c in select table_id from table_operations_private.catalog where branch_id=split_part(p_scope,':',2) loop
   e:=table_operations_private.auto_evidence_v1(p_scope,p_day,c.table_id);
   if e is not null then
    keys:=keys||jsonb_build_object(c.table_id::text,e);
    shown:=shown||jsonb_build_object(c.table_id::text,jsonb_build_object('receiptId',e->'receiptId'));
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
  -- A table with its own key keeps that entry.
  shown:=table_operations_private.merged_payment_display_v1(p_scope,p_day)||shown;
 end if;
 select coalesce(jsonb_agg(distinct x.table_id) filter(where collecting or not (keys ? x.table_id::text)),'[]'),
  coalesce(jsonb_agg(distinct x.table_id) filter(where not (shown ? x.table_id::text)),'[]') into review,shown_review
  from table_operations_private.payment_observations x where x.scope=p_scope and x.business_date=p_day
   and x.generation=cfg.generation;
 display:=jsonb_build_object('version',1,'collecting',collecting,'receipts',shown,'cleanedTableIds',cleaned,
  'observations',observations,'reviewTableIds',shown_review);
 -- Execution contract, unchanged: no key, cleaning or timer proof at all while a collection runs.
 if collecting then keys:='{}';cleaned:='[]';observations:='{}';end if;
 return jsonb_build_object('enabled',true,'manualEnabled',manual,'serverNow',at_time,
  'snapshot',snap,'receipts',receipts,'keys',keys,'cleanedTableIds',cleaned,'observations',observations,'reviewTableIds',review,
  'display',display);
end $$;

create or replace function table_operations_private.context_v1(p_scope text,p_day date) returns jsonb
language plpgsql stable security definer set search_path='' set lock_timeout='3s' as $$
declare snap jsonb; receipts jsonb; keys jsonb:='{}'; cleaned jsonb:='[]'; c record; e jsonb;
 display jsonb; shown jsonb:='{}'; verified boolean; collecting boolean;
begin
 if (select enabled from table_operations_private.config where singleton) is distinct from true then return jsonb_build_object('enabled',false);end if;
 if p_scope is null or p_scope !~ '^[a-f0-9]{64}:[a-zA-Z0-9-]+$' or p_day is distinct from public.store_business_date_for_timestamp_v1(statement_timestamp())::date then
  raise exception 'cleaning_stale' using errcode='PT409';end if;
 snap:=pos_open_orders_private.read_v1(p_scope,p_day);
 receipts:=table_operations_private.receipts_v1(p_scope,p_day);
 select exists(select 1 from pos_open_orders_private.sync_state where scope=p_scope and business_date=p_day and last_error_code is null
  and last_success_at between statement_timestamp()-interval '10 minutes' and statement_timestamp()) into verified;
 collecting:=exists(select 1 from pos_open_orders_private.runs where scope=p_scope and status='collecting' and lease_until>statement_timestamp());
 if verified then
  for c in select table_id from table_operations_private.catalog where branch_id=split_part(p_scope,':',2) loop
   e:=table_operations_private.evidence_v1(p_scope,p_day,c.table_id);
   if e is not null then
    keys:=keys||jsonb_build_object(c.table_id::text,jsonb_build_object('receiptId',e->'receiptId','evidenceKey',e->'evidenceKey'));
    shown:=shown||jsonb_build_object(c.table_id::text,jsonb_build_object('receiptId',e->'receiptId'));
    if exists(select 1 from table_operations_private.cleaning_events x where scope=p_scope and table_id=c.table_id and business_date=p_day and evidence_key=e->>'evidenceKey'
      and not exists(select 1 from table_operations_private.invalidations i where i.event_id=x.id)) then
     cleaned:=cleaned||jsonb_build_array(c.table_id);end if;
   end if;
  end loop;
 end if;
 -- This context never turns a payment unknown: it needs only the evidence of cleaned tables.
 display:=jsonb_build_object('version',1,'collecting',collecting,'receipts',shown,'cleanedTableIds',cleaned);
 if collecting then keys:='{}';cleaned:='[]';end if;
 return jsonb_build_object('enabled',true,'snapshot',snap,'receipts',receipts,'keys',keys,'cleanedTableIds',cleaned,'display',display);
end $$;

do $$ declare f record; begin
 for f in select * from (values
  ('table_operations_private.auto_context_v1(text,date,uuid)','754b1193d3f7e1abf38e835e3951993b'),
  ('table_operations_private.context_v1(text,date)','858475587b5570bc2a59c83784a73fcd')) v(signature,body_md5) loop
  if not exists(select 1 from pg_proc p where p.oid=to_regprocedure(f.signature)
    and md5(replace(p.prosrc,E'\r\n',E'\n'))=f.body_md5 and p.prosecdef and p.provolatile='s'
    and p.proconfig @> array['search_path=""']
    and has_function_privilege('service_role',p.oid,'EXECUTE')
    and not has_function_privilege('anon',p.oid,'EXECUTE')
    and not has_function_privilege('authenticated',p.oid,'EXECUTE')) then
   raise exception 'tables_display_evidence_postcheck_failed: %',f.signature;end if;
 end loop;
 if has_function_privilege('service_role','table_operations_private.merged_payment_display_v1(text,date)','EXECUTE')
  or has_function_privilege('anon','table_operations_private.merged_payment_display_v1(text,date)','EXECUTE')
  or has_function_privilege('authenticated','table_operations_private.merged_payment_display_v1(text,date)','EXECUTE') then
  raise exception 'tables_display_evidence_helper_exposed';end if;
end $$;
commit;
