-- BABA-TABLE-ACCURACY-02-FIX-01. NOT APPLIED: production apply needs separate approval.
-- Apply right AFTER 20270101095953_tables_bill_evidence_v3 (it provides bill_evidence_version_v1) and BEFORE the app.
--
-- 1. Saving. confirm_v1 / observe_payments_v1 compare orders and receipt versions under their locks, but a
--    receipt version covers POS lines only. A line of another source committed after the app's last read was
--    therefore not seen. v2 takes the same locks in the same order, compares the whole stored bill again and
--    only then calls v1, whose checks, idempotency and refusals all stay in force.
--    A paid bill whose order is still unfinished needs that proof, and an order last listed at or before its
--    bill's time is not saved at all until the next collection. In a batch only the affected table is left out.
-- 2. 15 minutes. A timer or cleaning ended only when an order's status, table or closure changed. Items added
--    after the payment did not end it, so once they were gone an old, expired timer returned the table at once.
--    Each new timer and cleaning now notes its order's items; a commit that changes them ends it for good, also
--    when they change back. So does another active bill of the same order, whatever table it names. A collection
--    that brought no lines is a gap, not a change. Nothing is written by a read.
-- 3. The v2 contexts also say saveContract = 2, so the app can tell that all of this is in force.
--
-- v1 functions, keys, epochs, existing triggers, existing rows and grants are unchanged. The previous app keeps
-- calling v1 and ignores the new field; 2. applies to its timers as well. Timers and cleanings saved before this
-- migration have no note and keep their previous rule until the business day ends.
begin;
set local lock_timeout = '5s';

do $$ declare f record; begin
 for f in select * from (values
   ('table_operations_private.confirm_v1(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb)','740581c29efd00d9304f7d7f131de6f1'),
   ('table_operations_private.observe_payments_v1(text,date,uuid,jsonb,jsonb,jsonb)','a7088e461d7cecfa2ec9e3b59ea9b826'),
   ('table_operations_private.receipt_business_v1(jsonb)','4b26420820fd08547baf4e6909462573'),
   ('public.tables_cleaning_context_v2(text,date)','988c426aed30bae233cdf9f404fab4af'),
   ('public.tables_auto_context_v2(text,date,uuid)','dd6e7b233687012eebe0a476dac128e3')) x(name,hash) loop
  if to_regprocedure(f.name) is null or (select md5(replace(p.prosrc,E'\r\n',E'\n')) from pg_proc p where p.oid=to_regprocedure(f.name)) is distinct from f.hash then
   raise exception 'tables_save_evidence_source_mismatch: %',f.name;end if;
 end loop;
 if to_regprocedure('table_operations_private.bill_evidence_version_v1(bigint)') is null then raise exception 'tables_save_evidence_dependency_missing';end if;
end $$;

-- What the collection says about the order of a paid bill. ended: nothing more to prove here (finished, closed,
-- merged, quarantined or unknown to the collection; the existing proofs decide). pending: last listed unfinished
-- at or before the bill's time. compare: its items must have been compared with the bill.
create function table_operations_private.paid_order_state_v1(p_scope text,p_day date,p_receipt bigint) returns text
language sql stable set search_path='' as $$
 select coalesce((select case
   when o.status in(4,5) or o.quarantined_at is not null or o.closure_receipt_id is not null or o.closure_merged_into_order_id is not null
     or o.merge_target_order_id is not null or exists(select 1 from pos_open_orders_private.orders m where m.scope=p_scope and m.business_date=p_day
      and lower(o.order_id) in(lower(m.merge_target_order_id),lower(m.closure_merged_into_order_id))) then 'ended'
   when r.ref_date is null or o.observed_at<=r.ref_date then 'pending'
   when o.status=2 or o.status in(1,3) and position(',' in o.table_name)=0 and btrim(o.table_name)<>''
     and lower(btrim(o.table_name))=lower(btrim(r.raw_json->>'TableName')) then 'compare'
   else 'ended' end
  from public.pos_sales_receipts r join pos_open_orders_private.orders o on o.scope=p_scope and o.business_date=p_day
   and lower(o.order_id)=lower(btrim(r.raw_json->>'OrderId')) where r.id=p_receipt limit 1),'ended')
$$;
create function table_operations_private.save_refused_v1(p_scope text,p_day date,p_receipt bigint,p_evidence text) returns boolean
language sql stable set search_path='' as $$
 select p_receipt is null or state='pending' or p_evidence is null and state='compare'
  or p_evidence is not null and p_evidence is distinct from table_operations_private.bill_evidence_version_v1(p_receipt)
 from table_operations_private.paid_order_state_v1(p_scope,p_day,p_receipt) state
$$;

create function table_operations_private.confirm_v2(p_scope text,p_day date,p_table uuid,p_actor bigint,p_request uuid,
 p_receipt bigint,p_key text,p_snapshot jsonb,p_receipts jsonb,p_evidence text) returns jsonb
language plpgsql security definer set search_path='' set lock_timeout='3s' as $$
begin
 if p_scope is null or p_receipt is null then raise exception 'cleaning_invalid' using errcode='22023';end if;
 if (select enabled from table_operations_private.config where singleton) is distinct from true then raise exception 'cleaning_disabled' using errcode='55000';end if;
 -- The locks of confirm_v1, in its order. From here no order, receipt or line of any source can change; each
 -- statement below sees everything committed before the locks were granted.
 perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:'||p_scope,0));
 lock table public.pos_sales_receipts in share mode;
 lock table public.pos_sales_receipt_lines in share mode;
 if table_operations_private.save_refused_v1(p_scope,p_day,p_receipt,p_evidence) then raise exception 'cleaning_stale' using errcode='PT409';end if;
 return table_operations_private.confirm_v1(p_scope,p_day,p_table,p_actor,p_request,p_receipt,p_key,p_snapshot,p_receipts);
end $$;

-- p_tables as in v1, plus "evidence" per table (null: its bill did not have to be read).
create function table_operations_private.observe_payments_v2(p_scope text,p_day date,p_activation uuid,
 p_tables jsonb,p_snapshot jsonb,p_receipts jsonb) returns jsonb
language plpgsql security definer set search_path='' set lock_timeout='150ms' set statement_timeout='2s' as $$
declare kept jsonb; total integer;
begin
 if p_scope is null or jsonb_typeof(p_tables) is distinct from 'array' or jsonb_array_length(p_tables)>27
  or exists(select 1 from jsonb_array_elements(p_tables) c where jsonb_typeof(c->'receiptId') is distinct from 'number'
   or coalesce(jsonb_typeof(c->'evidence'),'') not in('string','null')) then raise exception 'auto_normal_invalid' using errcode='22023';end if;
 if not exists(select 1 from table_operations_private.auto_config where singleton and enabled and activation_key=p_activation) then
  return jsonb_build_object('saved',0,'enabled',false);end if;
 perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:'||p_scope,0));
 lock table public.pos_sales_receipts in share mode;
 lock table public.pos_sales_receipt_lines in share mode;
 select coalesce(jsonb_agg(c),'[]'::jsonb) into kept from jsonb_array_elements(p_tables) c
  where not table_operations_private.save_refused_v1(p_scope,p_day,(c->>'receiptId')::bigint,c->>'evidence');
 total:=jsonb_array_length(p_tables)-jsonb_array_length(kept);
 return table_operations_private.observe_payments_v1(p_scope,p_day,p_activation,kept,p_snapshot,p_receipts)||jsonb_build_object('skipped',total);
end $$;

-- The items of an order as collected. null: that collection brought no lines. Kitchen progress (line_status) is no
-- change of the order, except 6, whose meaning is unknown.
create function table_operations_private.order_content_v1(p_scope text,p_day date,p_order text) returns text
language sql stable set search_path='' as $$
 select case when o.has_lines then md5(coalesce((select jsonb_agg(jsonb_build_array(l.detail_id,l.parent_detail_id,l.addition_id,l.item_id,
   case when l.item_id is null and l.addition_id is null then l.item_name end,trim_scale(l.quantity),trim_scale(l.price),trim_scale(l.amount),
   l.is_orphan_option,l.line_status is not distinct from 6) order by l.detail_id)
  from pos_open_orders_private.order_lines l where l.scope=o.scope and l.business_date=o.business_date and l.order_id=o.order_id and not l.is_canceled),'[]'::jsonb)::text) end
 from pos_open_orders_private.orders o where o.scope=p_scope and o.business_date=p_day and o.order_id=p_order
$$;

alter table table_operations_private.payment_observations add column order_id text, add column order_total numeric, add column order_content text;
alter table table_operations_private.cleaning_events add column order_id text, add column order_total numeric, add column order_content text;
create index payment_observations_order on table_operations_private.payment_observations(order_id) where order_id is not null;
create index cleaning_events_order on table_operations_private.cleaning_events(order_id) where order_id is not null;

create function table_operations_private.note_order_v1() returns trigger language plpgsql security definer set search_path='' as $$
begin
 select lower(btrim(r.raw_json->>'OrderId')) into new.order_id from public.pos_sales_receipts r where r.id=new.receipt_id;
 select o.total_amount,table_operations_private.order_content_v1(o.scope,o.business_date,o.order_id) into new.order_total,new.order_content
  from pos_open_orders_private.orders o where o.scope=new.scope and o.business_date=new.business_date and lower(o.order_id)=new.order_id limit 1;
 return new;
end $$;
create trigger tables_auto_note_order before insert on table_operations_private.payment_observations
 for each row execute function table_operations_private.note_order_v1();
create trigger tables_cleaning_note_order before insert on table_operations_private.cleaning_events
 for each row execute function table_operations_private.note_order_v1();

-- Judged at commit, like the existing order hooks: the collector rewrites every order in each run.
create function table_operations_private.invalidate_content_v1() returns trigger language plpgsql security definer set search_path='' as $$
declare v_auto boolean; v_manual boolean; v_total numeric; v_content text; v_id text:=lower(new.order_id);
begin
 v_auto:=coalesce((select enabled from table_operations_private.auto_config where singleton),false)
  and exists(select 1 from table_operations_private.payment_observations e where e.order_id=v_id and e.scope=new.scope and e.business_date=new.business_date);
 v_manual:=coalesce((select enabled from table_operations_private.config where singleton),false)
  and exists(select 1 from table_operations_private.cleaning_events e where e.order_id=v_id and e.scope=new.scope and e.business_date=new.business_date);
 if not (v_auto or v_manual) then return new;end if;
 select o.total_amount,table_operations_private.order_content_v1(o.scope,o.business_date,o.order_id) into v_total,v_content
  from pos_open_orders_private.orders o where o.scope=new.scope and o.business_date=new.business_date and o.order_id=new.order_id;
 if not found then return new;end if;
 if v_auto then insert into table_operations_private.auto_invalidations(event_id,reason)
  select e.id,'order_items_changed' from table_operations_private.payment_observations e
  where e.order_id=v_id and e.scope=new.scope and e.business_date=new.business_date and (e.order_total<>v_total or e.order_content<>v_content)
   and not exists(select 1 from table_operations_private.auto_invalidations i where i.event_id=e.id) on conflict(event_id) do nothing;end if;
 if v_manual then insert into table_operations_private.invalidations(event_id,reason)
  select e.id,'order_items_changed' from table_operations_private.cleaning_events e
  where e.order_id=v_id and e.scope=new.scope and e.business_date=new.business_date and (e.order_total<>v_total or e.order_content<>v_content)
   and not exists(select 1 from table_operations_private.invalidations i where i.event_id=e.id) on conflict(event_id) do nothing;end if;
 return new;
end $$;
create constraint trigger tables_order_content_invalidation after insert or update on pos_open_orders_private.orders
 deferrable initially deferred for each row execute function table_operations_private.invalidate_content_v1();

-- A second active bill of the same order, before or after the change. The existing hooks know it only by its table.
create function table_operations_private.invalidate_other_bill_v1() returns trigger language plpgsql security definer set search_path='' as $$
declare v_orders text[]:='{}'; v_id bigint; v_auto boolean; v_manual boolean;
begin
 v_auto:=coalesce((select enabled from table_operations_private.auto_config where singleton),false);
 v_manual:=coalesce((select enabled from table_operations_private.config where singleton),false);
 if not (v_auto or v_manual) then return null;end if;
 if tg_op='UPDATE' and table_operations_private.receipt_business_v1(to_jsonb(new)) is not distinct from table_operations_private.receipt_business_v1(to_jsonb(old)) then return null;end if;
 if tg_op<>'INSERT' then v_id:=old.id;
  if old.source='cukcuk' and old.is_canceled is not true and (old.payment_status is null or old.payment_status not in(4,5)) then v_orders:=v_orders||lower(btrim(old.raw_json->>'OrderId'));end if;end if;
 if tg_op<>'DELETE' then v_id:=new.id;
  if new.source='cukcuk' and new.is_canceled is not true and (new.payment_status is null or new.payment_status not in(4,5)) then v_orders:=v_orders||lower(btrim(new.raw_json->>'OrderId'));end if;end if;
 if v_auto then insert into table_operations_private.auto_invalidations(event_id,reason)
  select e.id,'other_bill_changed' from table_operations_private.payment_observations e where e.order_id=any(v_orders) and e.receipt_id<>v_id
   and not exists(select 1 from table_operations_private.auto_invalidations i where i.event_id=e.id) on conflict(event_id) do nothing;end if;
 if v_manual then insert into table_operations_private.invalidations(event_id,reason)
  select e.id,'other_bill_changed' from table_operations_private.cleaning_events e where e.order_id=any(v_orders) and e.receipt_id<>v_id
   and not exists(select 1 from table_operations_private.invalidations i where i.event_id=e.id) on conflict(event_id) do nothing;end if;
 return null;
end $$;
create trigger tables_other_bill_invalidation after insert or update or delete on public.pos_sales_receipts
 for each row execute function table_operations_private.invalidate_other_bill_v1();

create or replace function public.tables_cleaning_context_v2(p_scope text,p_day date) returns jsonb
language sql stable security invoker set search_path='' as $$
 with c as materialized (select table_operations_private.context_v1(p_scope,p_day) v)
 select case when v->'enabled'='true'::jsonb then v||jsonb_build_object('saveContract',2,'billTotals',table_operations_private.bill_totals_v1(p_scope,p_day)) else v end from c $$;
create or replace function public.tables_auto_context_v2(p_scope text,p_day date,p_activation uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
 with c as materialized (select table_operations_private.auto_context_v1(p_scope,p_day,p_activation) v)
 select case when v->'enabled'='true'::jsonb then v||jsonb_build_object('saveContract',2,'billTotals',table_operations_private.bill_totals_v1(p_scope,p_day)) else v end from c $$;

create function public.tables_cleaning_confirm_v2(p_scope text,p_day date,p_table uuid,p_actor bigint,p_request uuid,p_receipt bigint,p_key text,p_snapshot jsonb,p_receipts jsonb,p_evidence text)
returns jsonb language sql security invoker set search_path='' as $$
 select table_operations_private.confirm_v2(p_scope,p_day,p_table,p_actor,p_request,p_receipt,p_key,p_snapshot,p_receipts,p_evidence) $$;
create function public.tables_observe_payments_v2(p_scope text,p_day date,p_activation uuid,p_tables jsonb,p_snapshot jsonb,p_receipts jsonb)
returns jsonb language sql security invoker set search_path='' as $$
 select table_operations_private.observe_payments_v2(p_scope,p_day,p_activation,p_tables,p_snapshot,p_receipts) $$;

revoke all on function table_operations_private.paid_order_state_v1(text,date,bigint),table_operations_private.save_refused_v1(text,date,bigint,text),
 table_operations_private.order_content_v1(text,date,text),table_operations_private.note_order_v1(),table_operations_private.invalidate_content_v1(),
 table_operations_private.invalidate_other_bill_v1(),
 table_operations_private.confirm_v2(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb,text),table_operations_private.observe_payments_v2(text,date,uuid,jsonb,jsonb,jsonb),
 public.tables_cleaning_confirm_v2(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb,text),public.tables_observe_payments_v2(text,date,uuid,jsonb,jsonb,jsonb)
 from public,anon,authenticated,service_role;
grant execute on function table_operations_private.confirm_v2(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb,text),table_operations_private.observe_payments_v2(text,date,uuid,jsonb,jsonb,jsonb),
 public.tables_cleaning_confirm_v2(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb,text),public.tables_observe_payments_v2(text,date,uuid,jsonb,jsonb,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
