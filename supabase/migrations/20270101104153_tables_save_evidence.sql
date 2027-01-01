-- BABA-TABLE-ACCURACY-02-FIX-01 to FIX-03. NOT APPLIED: production apply needs separate approval.
-- Apply right AFTER 20270101095953_tables_bill_evidence_v3 (it provides bill_evidence_version_v1) and BEFORE the app.
--
-- 1. Saving. confirm_v1 / observe_payments_v1 compare orders and receipt versions under their locks, but a
--    receipt version covers POS lines only. A line of another source committed after the app's last read was
--    therefore not seen. v2 takes the same locks in the same order, compares the stored bills again and
--    only then calls v1, whose checks, idempotency and refusals all stay in force.
--    A table is shown as paid because of EVERY order on it, not only the one of its latest bill (FIX-02). The
--    database itself finds the paid bills of the table: for each whose order is still unfinished the app must
--    send exactly one proof, no other proof is accepted, and an order last listed at or before its bill's time
--    holds the table until the next collection. In a batch only the affected table is left out.
-- 2. 15 minutes. A timer or cleaning ended only when an order's status, table or closure changed. Items added
--    after the payment did not end it, so once they were gone an old, expired timer returned the table at once.
--    Each new timer and cleaning now notes the orders it rests on; a commit that changes the items of one ends it
--    for good, also when they change back. So does a change of another bill of these orders, whatever table it
--    names, within the same branch and the business days evidence_v1 itself looks at (the day and the next).
--    A collection that brought no lines is a gap, not a change. Nothing is written by a read.
-- 3. The v2 contexts also say saveContract = 3, so the app can tell that all of this is in force. (2 was the
--    never applied FIX-01 form, which knew only the latest bill.)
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

-- The paid bills a table's state rests on, for p_wanted = [{tableId, receiptId}]: its latest bill and those whose
-- order is listed at the table or which name it. Only a bill that is its order's single active one; anything else
-- already leaves the table without a key. state, by the order as collected:
-- ended: nothing more to prove here (finished, closed, merged, quarantined or unknown to the collection; the existing
-- proofs decide). pending: last listed unfinished at or before the bill's time. compare: the app compares its items
-- with the bill (billReceiptIds in lib/sales/table-bill-evidence.ts).
create function table_operations_private.table_bills_v1(p_scope text,p_day date,p_wanted jsonb)
returns table(table_id text,receipt_id bigint,latest boolean,order_id text,status integer,total numeric,order_key text,state text)
language sql stable set search_path='' as $$
 with bills as materialized (select r.id,lower(btrim(r.raw_json->>'OrderId')) order_id,r.raw_json->>'TableName' table_name,
   pos_open_orders_private.merge_table_tokens_v1(r.raw_json->>'TableName') names,r.ref_date,r.business_date,
   coalesce(r.payment_status=3 and r.is_canceled=false,false) paid,count(*) over (partition by lower(btrim(r.raw_json->>'OrderId'))) active
  from public.pos_sales_receipts r where r.source='cukcuk' and r.branch_id=split_part(p_scope,':',2) and r.business_date between p_day and p_day+1
   and r.is_canceled is not true and (r.payment_status is null or r.payment_status not in(4,5))),
 targets as materialized (select lower(t) order_id from pos_open_orders_private.orders m cross join unnest(array[m.merge_target_order_id,m.closure_merged_into_order_id]) t
  where m.scope=p_scope and m.business_date=p_day and t is not null),
 wanted as (select c.table_id::text table_id,lower(c.table_name) name,(w->>'receiptId')::bigint receipt_id
  from jsonb_array_elements(p_wanted) w join table_operations_private.catalog c on c.table_id::text=w->>'tableId' and c.branch_id=split_part(p_scope,':',2))
 select w.table_id,b.id,b.id=w.receipt_id,b.order_id,o.status,o.total_amount,o.order_id,case
   when o.order_id is null or o.status in(4,5) or o.quarantined_at is not null or o.closure_receipt_id is not null
     or o.closure_merged_into_order_id is not null or o.merge_target_order_id is not null then 'ended'
   when b.order_id in(select t.order_id from targets t) then case when o.status=2 then 'compare' else 'ended' end
   when b.ref_date is null or o.observed_at<=b.ref_date then 'pending'
   when o.status=2 or o.status in(1,3) and b.business_date=p_day and position(',' in o.table_name)=0 and btrim(o.table_name)<>''
     and lower(btrim(normalize(o.table_name,NFC)))=lower(btrim(normalize(b.table_name,NFC))) then 'compare'
   else 'ended' end
 from bills b left join pos_open_orders_private.orders o on o.scope=p_scope and o.business_date=p_day and lower(o.order_id)=b.order_id
 join wanted w on b.id=w.receipt_id or exists(select 1 from unnest(b.names) n where lower(n)=w.name)
  or exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(o.table_name)) n where lower(n)=w.name)
 where b.paid and b.active=1 and b.order_id<>''
$$;
-- The tables of p_tables = [{tableId, receiptId, evidence: [{receiptId, evidence}]}] whose save must be refused. The
-- app's list counts only when it is exactly the database's own: none missing, doubled, added or outdated.
create function table_operations_private.save_refused_v1(p_scope text,p_day date,p_tables jsonb) returns text[]
language sql stable set search_path='' as $$
 with bill as materialized (select * from table_operations_private.table_bills_v1(p_scope,p_day,p_tables)),
 version as materialized (select r.receipt_id,table_operations_private.bill_evidence_version_v1(r.receipt_id) evidence
  from (select distinct b.receipt_id from bill b where b.state='compare') r)
 select coalesce(array_agg(t->>'tableId'),'{}') from jsonb_array_elements(p_tables) t
 where not exists(select 1 from bill b where b.table_id=t->>'tableId' and b.latest and b.receipt_id=(t->>'receiptId')::bigint)
  or exists(select 1 from bill b where b.table_id=t->>'tableId' and b.state='pending')
  or (select jsonb_agg(distinct jsonb_build_object('receiptId',v.receipt_id,'evidence',v.evidence)) from bill b join version v using(receipt_id)
    where b.table_id=t->>'tableId' and b.state='compare')
   is distinct from (select jsonb_agg(g order by g) from jsonb_array_elements(t->'evidence') g)
$$;
-- A list of proofs: objects with a receipt number and a text. Anything else is no request of the app.
create function table_operations_private.valid_proofs_v1(p_value jsonb) returns boolean
language sql immutable set search_path='' as $$
 select case when jsonb_typeof(p_value)='array' then not exists(select 1 from jsonb_array_elements(p_value) g
  where jsonb_typeof(g->'receiptId') is distinct from 'number' or jsonb_typeof(g->'evidence') is distinct from 'string') else false end
$$;

create function table_operations_private.confirm_v2(p_scope text,p_day date,p_table uuid,p_actor bigint,p_request uuid,
 p_receipt bigint,p_key text,p_snapshot jsonb,p_receipts jsonb,p_evidence jsonb) returns jsonb
language plpgsql security definer set search_path='' set lock_timeout='3s' as $$
begin
 if p_scope is null or p_table is null or p_receipt is null or not table_operations_private.valid_proofs_v1(p_evidence) then raise exception 'cleaning_invalid' using errcode='22023';end if;
 if (select enabled from table_operations_private.config where singleton) is distinct from true then raise exception 'cleaning_disabled' using errcode='55000';end if;
 -- The locks of confirm_v1, in its order. From here no order, receipt or line of any source can change; each
 -- statement below sees everything committed before the locks were granted.
 perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:'||p_scope,0));
 lock table public.pos_sales_receipts in share mode;
 lock table public.pos_sales_receipt_lines in share mode;
 if table_operations_private.save_refused_v1(p_scope,p_day,jsonb_build_array(jsonb_build_object('tableId',p_table,'receiptId',p_receipt,'evidence',p_evidence)))<>'{}' then raise exception 'cleaning_stale' using errcode='PT409';end if;
 return table_operations_private.confirm_v1(p_scope,p_day,p_table,p_actor,p_request,p_receipt,p_key,p_snapshot,p_receipts);
end $$;

-- p_tables as in v1, plus "evidence" per table ([]: none of its bills had to be read).
create function table_operations_private.observe_payments_v2(p_scope text,p_day date,p_activation uuid,
 p_tables jsonb,p_snapshot jsonb,p_receipts jsonb) returns jsonb
language plpgsql security definer set search_path='' set lock_timeout='150ms' set statement_timeout='2s' as $$
declare kept jsonb; refused text[];
begin
 if p_scope is null or jsonb_typeof(p_tables) is distinct from 'array' or jsonb_array_length(p_tables)>27
  or exists(select 1 from jsonb_array_elements(p_tables) c where jsonb_typeof(c->'receiptId') is distinct from 'number'
   or jsonb_typeof(c->'tableId') is distinct from 'string' or not table_operations_private.valid_proofs_v1(c->'evidence')) then raise exception 'auto_normal_invalid' using errcode='22023';end if;
 if not exists(select 1 from table_operations_private.auto_config where singleton and enabled and activation_key=p_activation) then
  return jsonb_build_object('saved',0,'enabled',false);end if;
 perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:'||p_scope,0));
 lock table public.pos_sales_receipts in share mode;
 lock table public.pos_sales_receipt_lines in share mode;
 refused:=table_operations_private.save_refused_v1(p_scope,p_day,p_tables);
 select coalesce(jsonb_agg(c),'[]'::jsonb) into kept from jsonb_array_elements(p_tables) c where c->>'tableId'<>all(refused);
 return table_operations_private.observe_payments_v1(p_scope,p_day,p_activation,kept,p_snapshot,p_receipts)||jsonb_build_object('skipped',jsonb_array_length(p_tables)-jsonb_array_length(kept));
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

-- orders: {order id: {receipt, total, content}} of the orders the row rests on. null: saved before this migration.
alter table table_operations_private.payment_observations add column orders jsonb;
alter table table_operations_private.cleaning_events add column orders jsonb;
create index payment_observations_day on table_operations_private.payment_observations(business_date);
create index cleaning_events_day on table_operations_private.cleaning_events(business_date);

-- Every paid bill of the table, also one whose order ended or was never collected (FIX-03): another bill of that order
-- takes the payment back. Items only of the latest bill's order and of orders not proven to have ended; of the others
-- just the order and bill IDs, so their items never matter. Merges keep merged_event_void_v1 as well.
create function table_operations_private.note_orders_v1() returns trigger language plpgsql security definer set search_path='' as $$
begin
 select coalesce(jsonb_object_agg(b.order_id,jsonb_build_object('receipt',b.receipt_id)||case when b.latest or b.state<>'ended' then
   jsonb_build_object('total',b.total,'content',table_operations_private.order_content_v1(new.scope,new.business_date,b.order_key)) else '{}'::jsonb end),'{}'::jsonb)
  into new.orders from table_operations_private.table_bills_v1(new.scope,new.business_date,jsonb_build_array(jsonb_build_object('tableId',new.table_id,'receiptId',new.receipt_id))) b;
 return new;
end $$;
create trigger tables_auto_note_order before insert on table_operations_private.payment_observations
 for each row execute function table_operations_private.note_orders_v1();
create trigger tables_cleaning_note_order before insert on table_operations_private.cleaning_events
 for each row execute function table_operations_private.note_orders_v1();

-- Judged at commit, like the existing order hooks: the collector rewrites every order in each run.
create function table_operations_private.invalidate_content_v1() returns trigger language plpgsql security definer set search_path='' as $$
declare v_auto boolean; v_manual boolean; v_total numeric; v_content text; v_id text:=lower(new.order_id);
begin
 v_auto:=coalesce((select enabled from table_operations_private.auto_config where singleton),false)
  and exists(select 1 from table_operations_private.payment_observations e where e.business_date=new.business_date and e.scope=new.scope and e.orders ? v_id);
 v_manual:=coalesce((select enabled from table_operations_private.config where singleton),false)
  and exists(select 1 from table_operations_private.cleaning_events e where e.business_date=new.business_date and e.scope=new.scope and e.orders ? v_id);
 if not (v_auto or v_manual) then return new;end if;
 select o.total_amount,table_operations_private.order_content_v1(o.scope,o.business_date,o.order_id) into v_total,v_content
  from pos_open_orders_private.orders o where o.scope=new.scope and o.business_date=new.business_date and o.order_id=new.order_id;
 if not found then return new;end if;
 if v_auto then insert into table_operations_private.auto_invalidations(event_id,reason)
  select e.id,'order_items_changed' from table_operations_private.payment_observations e
  where e.business_date=new.business_date and e.scope=new.scope and ((e.orders->v_id->>'total')::numeric<>v_total or e.orders->v_id->>'content'<>v_content)
   and not exists(select 1 from table_operations_private.auto_invalidations i where i.event_id=e.id) on conflict(event_id) do nothing;end if;
 if v_manual then insert into table_operations_private.invalidations(event_id,reason)
  select e.id,'order_items_changed' from table_operations_private.cleaning_events e
  where e.business_date=new.business_date and e.scope=new.scope and ((e.orders->v_id->>'total')::numeric<>v_total or e.orders->v_id->>'content'<>v_content)
   and not exists(select 1 from table_operations_private.invalidations i where i.event_id=e.id) on conflict(event_id) do nothing;end if;
 return new;
end $$;
create constraint trigger tables_order_content_invalidation after insert or update on pos_open_orders_private.orders
 deferrable initially deferred for each row execute function table_operations_private.invalidate_content_v1();

-- A change of a bill of a noted order, other than the event's own bill (the existing hooks know that one). Only for
-- events of the bill's branch on its business day or the day before, the days evidence_v1 compares: the same order ID
-- at another branch or day is another order. p_items: a changed line counts only where the items were compared.
create function table_operations_private.invalidate_bill_v1(p_receipt bigint,p_branch text,p_day date,p_order text,p_items boolean) returns void
language plpgsql set search_path='' as $$
declare v_id text:=lower(btrim(p_order));
begin
 if coalesce((select enabled from table_operations_private.auto_config where singleton),false) then insert into table_operations_private.auto_invalidations(event_id,reason)
  select e.id,'other_bill_changed' from table_operations_private.payment_observations e where e.business_date in(p_day,p_day-1) and split_part(e.scope,':',2)=p_branch
   and e.receipt_id<>p_receipt and e.orders ? v_id and (not p_items or e.orders->v_id ? 'total')
   and not exists(select 1 from table_operations_private.auto_invalidations i where i.event_id=e.id) on conflict(event_id) do nothing;end if;
 if coalesce((select enabled from table_operations_private.config where singleton),false) then insert into table_operations_private.invalidations(event_id,reason)
  select e.id,'other_bill_changed' from table_operations_private.cleaning_events e where e.business_date in(p_day,p_day-1) and split_part(e.scope,':',2)=p_branch
   and e.receipt_id<>p_receipt and e.orders ? v_id and (not p_items or e.orders->v_id ? 'total')
   and not exists(select 1 from table_operations_private.invalidations i where i.event_id=e.id) on conflict(event_id) do nothing;end if;
end $$;
-- Active before or after the change, each side with its own branch, day and order.
create function table_operations_private.invalidate_other_bill_v1() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if tg_op='UPDATE' and table_operations_private.receipt_business_v1(to_jsonb(new)) is not distinct from table_operations_private.receipt_business_v1(to_jsonb(old)) then return null;end if;
 if tg_op<>'INSERT' and old.source='cukcuk' and old.is_canceled is not true and (old.payment_status is null or old.payment_status not in(4,5)) then
  perform table_operations_private.invalidate_bill_v1(old.id,old.branch_id,old.business_date,old.raw_json->>'OrderId',false);end if;
 if tg_op<>'DELETE' and new.source='cukcuk' and new.is_canceled is not true and (new.payment_status is null or new.payment_status not in(4,5)) then
  perform table_operations_private.invalidate_bill_v1(new.id,new.branch_id,new.business_date,new.raw_json->>'OrderId',false);end if;
 return null;
end $$;
create trigger tables_other_bill_invalidation after insert or update or delete on public.pos_sales_receipts
 for each row execute function table_operations_private.invalidate_other_bill_v1();
-- Only lines of a bill that counts (FIX-03), by the same rule as above; of a moved line each bill by itself. What changed
-- on a canceled bill takes effect when the bill becomes active again, and that change of the bill ends the event.
create function table_operations_private.invalidate_other_line_v1() returns trigger language plpgsql security definer set search_path='' as $$
declare v_ids bigint[]:='{}'; r record;
begin
 if tg_op='UPDATE' and table_operations_private.line_business_v1(to_jsonb(new)) is not distinct from table_operations_private.line_business_v1(to_jsonb(old)) then return null;end if;
 if tg_op<>'INSERT' then v_ids:=v_ids||old.receipt_id;end if;
 if tg_op<>'DELETE' then v_ids:=v_ids||new.receipt_id;end if;
 for r in select x.id,x.branch_id,x.business_date,x.raw_json->>'OrderId' order_id from public.pos_sales_receipts x where x.id=any(v_ids) and x.source='cukcuk'
  and x.is_canceled is not true and (x.payment_status is null or x.payment_status not in(4,5)) loop
  perform table_operations_private.invalidate_bill_v1(r.id,r.branch_id,r.business_date,r.order_id,true);end loop;
 return null;
end $$;
create trigger tables_other_line_invalidation after insert or update or delete on public.pos_sales_receipt_lines
 for each row execute function table_operations_private.invalidate_other_line_v1();

create or replace function public.tables_cleaning_context_v2(p_scope text,p_day date) returns jsonb
language sql stable security invoker set search_path='' as $$
 with c as materialized (select table_operations_private.context_v1(p_scope,p_day) v)
 select case when v->'enabled'='true'::jsonb then v||jsonb_build_object('saveContract',3,'billTotals',table_operations_private.bill_totals_v1(p_scope,p_day)) else v end from c $$;
create or replace function public.tables_auto_context_v2(p_scope text,p_day date,p_activation uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
 with c as materialized (select table_operations_private.auto_context_v1(p_scope,p_day,p_activation) v)
 select case when v->'enabled'='true'::jsonb then v||jsonb_build_object('saveContract',3,'billTotals',table_operations_private.bill_totals_v1(p_scope,p_day)) else v end from c $$;

create function public.tables_cleaning_confirm_v2(p_scope text,p_day date,p_table uuid,p_actor bigint,p_request uuid,p_receipt bigint,p_key text,p_snapshot jsonb,p_receipts jsonb,p_evidence jsonb)
returns jsonb language sql security invoker set search_path='' as $$
 select table_operations_private.confirm_v2(p_scope,p_day,p_table,p_actor,p_request,p_receipt,p_key,p_snapshot,p_receipts,p_evidence) $$;
create function public.tables_observe_payments_v2(p_scope text,p_day date,p_activation uuid,p_tables jsonb,p_snapshot jsonb,p_receipts jsonb)
returns jsonb language sql security invoker set search_path='' as $$
 select table_operations_private.observe_payments_v2(p_scope,p_day,p_activation,p_tables,p_snapshot,p_receipts) $$;

revoke all on function table_operations_private.table_bills_v1(text,date,jsonb),table_operations_private.save_refused_v1(text,date,jsonb),table_operations_private.valid_proofs_v1(jsonb),
 table_operations_private.order_content_v1(text,date,text),table_operations_private.note_orders_v1(),table_operations_private.invalidate_content_v1(),
 table_operations_private.invalidate_bill_v1(bigint,text,date,text,boolean),table_operations_private.invalidate_other_bill_v1(),table_operations_private.invalidate_other_line_v1(),
 table_operations_private.confirm_v2(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb,jsonb),table_operations_private.observe_payments_v2(text,date,uuid,jsonb,jsonb,jsonb),
 public.tables_cleaning_confirm_v2(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb,jsonb),public.tables_observe_payments_v2(text,date,uuid,jsonb,jsonb,jsonb)
 from public,anon,authenticated,service_role;
grant execute on function table_operations_private.confirm_v2(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb,jsonb),table_operations_private.observe_payments_v2(text,date,uuid,jsonb,jsonb,jsonb),
 public.tables_cleaning_confirm_v2(text,date,uuid,bigint,uuid,bigint,text,jsonb,jsonb,jsonb),public.tables_observe_payments_v2(text,date,uuid,jsonb,jsonb,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
