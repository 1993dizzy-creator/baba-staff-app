-- BABA-TABLE-ACCURACY-01 (Phase A). NOT APPLIED: production apply needs separate approval.
--
-- When a bill is issued again, the collector keeps the replaced POS lines as is_excluded=true.
-- tables_bill_evidence_v1 (20261231161805) lists them without that mark, so the app counts them against
-- the POS's own TotalItem and can never compare such a bill. v2 returns the same snapshot with the mark.
--
-- Adds ONE read-only function (public wrapper + private helper). Lines are still ALL lines that
-- receipt_version_v1 hashes, excluded ones included: the version keeps covering every mark, and the app
-- decides what to compare. Reads only. v1, the version, tables, triggers, policies and existing grants
-- are unchanged. The previous app keeps calling v1. The new app without this function keeps Status 2
-- orders unknown, so applying this BEFORE deploying the app avoids a temporary loss of proven bills.
begin;
set local lock_timeout = '5s';

-- The version must hash exactly these lines and their is_excluded mark (line endings ignored).
do $$ declare f record; begin
 for f in select * from (values
   ('table_operations_private.receipt_version_v1(bigint)','f3c2f7165bbb388acffb606a57f39179'),
   ('table_operations_private.line_business_v1(jsonb)','9905afbee937534aa56296c6f00cbd05'),
   ('table_operations_private.strip_sync_metadata_v1(jsonb)','53314ec1cfe7acd5c4a5a076fd69b9ec')) x(name,hash) loop
  if to_regprocedure(f.name) is null then raise exception 'tables_bill_evidence_v2_dependency_missing';end if;
  if (select md5(replace(p.prosrc,E'\r\n',E'\n')) from pg_proc p where p.oid=to_regprocedure(f.name)) is distinct from f.hash then
   raise exception 'tables_bill_evidence_v2_source_mismatch';end if;
 end loop;
end $$;

-- STABLE functions called here run on the calling statement's snapshot, so version, header and lines agree.
create function table_operations_private.bill_evidence_v2(p_receipts bigint[]) returns jsonb
language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object('contract',2,'id',r.id,'version',table_operations_private.receipt_version_v1(r.id),
  'ref_no',r.ref_no,'payment_status',r.payment_status,'is_canceled',r.is_canceled,'ref_date',r.ref_date,
  'receive_amount',r.receive_amount,'total_amount',r.total_amount,'final_amount',r.final_amount,'is_modified',r.is_modified,
  'item_count',r.raw_json->>'TotalItem','line_count',c.pos,'excluded_count',c.excluded,'other_lines',c.other,
  'lines',coalesce((select jsonb_agg(jsonb_build_object('item_id',l.item_id,'quantity',l.quantity,'unit_price',l.unit_price,
    'amount',l.amount,'discount_amount',l.discount_amount,'is_canceled',l.is_canceled,'is_excluded',l.is_excluded,
    'order_detail_id',l.raw_json->>'OrderDetailID','addition_id',l.raw_json->>'InventoryItemAdditionID') order by l.id)
   from public.pos_sales_receipt_lines l where l.receipt_id=r.id and l.source='cukcuk'),'[]'::jsonb)) order by r.id),'[]'::jsonb)
 from public.pos_sales_receipts r cross join lateral (select count(*) filter (where o.source='cukcuk') pos,
   count(*) filter (where o.source='cukcuk' and o.is_excluded) excluded,
   count(*) filter (where o.source is distinct from 'cukcuk') other
  from public.pos_sales_receipt_lines o where o.receipt_id=r.id) c
 -- A board has at most a few such bills; more ids than its 27 tables is not a board request.
 where r.source='cukcuk' and r.id=any(p_receipts) and cardinality(p_receipts)<=64
$$;
create function public.tables_bill_evidence_v2(p_receipts bigint[]) returns jsonb
language sql stable security invoker set search_path='' as $$
 select table_operations_private.bill_evidence_v2(p_receipts) $$;

revoke all on function table_operations_private.bill_evidence_v2(bigint[]),public.tables_bill_evidence_v2(bigint[])
 from public,anon,authenticated,service_role;
grant execute on function table_operations_private.bill_evidence_v2(bigint[]),public.tables_bill_evidence_v2(bigint[]) to service_role;
notify pgrst,'reload schema';
commit;
