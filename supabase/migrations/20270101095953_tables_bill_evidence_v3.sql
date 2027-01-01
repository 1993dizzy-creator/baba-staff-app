-- BABA-TABLE-ACCURACY-02 (Phase A). NOT APPLIED: production apply needs separate approval.
--
-- v2 (20270101072229) cannot say which bill line an option belongs to, nor whether the POS really sent a
-- price of 0. v3 returns the same one-snapshot answer with, per POS line: its own ID, its parent line,
-- its name, and is_explicit (the POS sent quantity, price and amount as numbers and they are the stored
-- ones). For the asked orders it also returns the lines the POS itself sent at 0, as the collector noted
-- them in the manifest of the very run that stored the order. Without such a note nothing is claimed.
--
-- Each bill also carries 'evidence': a hash of the whole stored bill, lines of every source included (the version
-- covers POS lines only). 20270101104153 compares it again under the locks of a save.
--
-- Adds ONE read-only function (public wrapper + private helpers). Reads only. v1, v2, receipt_version_v1,
-- the contexts, the collection functions, tables, triggers, policies and existing grants are unchanged.
-- The previous app keeps calling v2. The new app without this function keeps the affected orders unknown,
-- so apply this BEFORE deploying the app.
begin;
set local lock_timeout = '5s';

-- The version must hash exactly these lines, their is_excluded mark and their raw data (line endings ignored).
do $$ declare f record; begin
 for f in select * from (values
   ('table_operations_private.receipt_version_v1(bigint)','f3c2f7165bbb388acffb606a57f39179'),
   ('table_operations_private.line_business_v1(jsonb)','9905afbee937534aa56296c6f00cbd05'),
   ('table_operations_private.strip_sync_metadata_v1(jsonb)','53314ec1cfe7acd5c4a5a076fd69b9ec')) x(name,hash) loop
  if to_regprocedure(f.name) is null then raise exception 'tables_bill_evidence_v3_dependency_missing';end if;
  if (select md5(replace(p.prosrc,E'\r\n',E'\n')) from pg_proc p where p.oid=to_regprocedure(f.name)) is distinct from f.hash then
   raise exception 'tables_bill_evidence_v3_source_mismatch';end if;
 end loop;
end $$;

create function table_operations_private.bill_evidence_version_v1(p_id bigint) returns text
language sql stable set search_path='' as $$
 select md5(jsonb_build_array(table_operations_private.receipt_version_v1(p_id),coalesce((select jsonb_agg(
   table_operations_private.line_business_v1(to_jsonb(l)) order by table_operations_private.line_business_v1(to_jsonb(l))::text)
   from public.pos_sales_receipt_lines l where l.receipt_id=p_id and l.source is distinct from 'cukcuk'),'[]'::jsonb))::text)
$$;

-- STABLE functions called here run on the calling statement's snapshot, so version, header, lines and orders agree.
create function table_operations_private.bill_evidence_v3(p_receipts bigint[],p_scope text,p_day date,p_orders text[]) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('contract',3,'bills',
  -- A board has at most a few such bills; more ids than its 27 tables is not a board request.
  coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'version',table_operations_private.receipt_version_v1(r.id),
   'evidence',table_operations_private.bill_evidence_version_v1(r.id),
   'ref_no',r.ref_no,'payment_status',r.payment_status,'is_canceled',r.is_canceled,'ref_date',r.ref_date,
   'receive_amount',r.receive_amount,'total_amount',r.total_amount,'final_amount',r.final_amount,'is_modified',r.is_modified,
   'item_count',r.raw_json->>'TotalItem','line_count',c.pos,'excluded_count',c.excluded,'other_lines',c.other,
   'lines',coalesce((select jsonb_agg(jsonb_build_object('item_id',l.item_id,'item_name',l.item_name,'quantity',l.quantity,'unit_price',l.unit_price,
     'amount',l.amount,'discount_amount',l.discount_amount,'is_canceled',l.is_canceled,'is_excluded',l.is_excluded,
     'order_detail_id',l.raw_json->>'OrderDetailID','addition_id',l.raw_json->>'InventoryItemAdditionID',
     'line_id',l.raw_json->>'RefDetailId','parent_line_id',l.raw_json->>'ParentID',
     'is_explicit',coalesce(l.raw_json->'Quantity'=to_jsonb(l.quantity) and l.raw_json->'UnitPrice'=to_jsonb(l.unit_price)
       and l.raw_json->'Amount'=to_jsonb(l.amount),false)) order by l.id)
    from public.pos_sales_receipt_lines l where l.receipt_id=r.id and l.source='cukcuk'),'[]'::jsonb)) order by r.id)
   from public.pos_sales_receipts r cross join lateral (select count(*) filter (where o.source='cukcuk') pos,
     count(*) filter (where o.source='cukcuk' and o.is_excluded) excluded,
     count(*) filter (where o.source is distinct from 'cukcuk') other
    from public.pos_sales_receipt_lines o where o.receipt_id=r.id) c
   where r.source='cukcuk' and r.id=any(p_receipts) and cardinality(p_receipts)<=64),'[]'::jsonb),
  'orders',coalesce((select jsonb_agg(jsonb_build_object('order_id',o.order_id,'observed_at',o.observed_at,
   'free_lines',coalesce((select jsonb_agg(l.detail_id order by l.detail_id) from pos_open_orders_private.order_lines l
     where l.scope=o.scope and l.business_date=o.business_date and l.order_id=o.order_id and l.price=0 and l.amount=0 and l.quantity>0
      and exists(select 1 from pos_open_orders_private.runs n where n.id=o.run_id and n.scope=o.scope and n.business_date=o.business_date and n.status='committed'
       and n.manifest->'orderFreeLines' @> jsonb_build_object('version',1,'orders',jsonb_build_array(
        jsonb_build_object('orderId',o.order_id,'lines',jsonb_build_array(l.detail_id)))))),'[]'::jsonb)) order by o.order_id)
   from pos_open_orders_private.orders o
   where o.scope=p_scope and o.business_date=p_day and o.order_id=any(p_orders) and cardinality(p_orders)<=64),'[]'::jsonb))
$$;
create function public.tables_bill_evidence_v3(p_receipts bigint[],p_scope text,p_day date,p_orders text[]) returns jsonb
language sql stable security invoker set search_path='' as $$
 select table_operations_private.bill_evidence_v3(p_receipts,p_scope,p_day,p_orders) $$;

revoke all on function table_operations_private.bill_evidence_version_v1(bigint),table_operations_private.bill_evidence_v3(bigint[],text,date,text[]),public.tables_bill_evidence_v3(bigint[],text,date,text[])
 from public,anon,authenticated,service_role;
grant execute on function table_operations_private.bill_evidence_v3(bigint[],text,date,text[]),public.tables_bill_evidence_v3(bigint[],text,date,text[]) to service_role;
notify pgrst,'reload schema';
commit;
