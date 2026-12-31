-- BABA-TABLE-HOME-01-STATUS2-FINAL-FIX-02. NOT APPLIED: production apply needs separate approval.
--
-- A Status 2 order is judged by comparing it with its bill, line by line. The bill and the version it
-- is trusted under must be one fact. Separate reads (version, bill, version again) cannot show that: a
-- bill that changes A -> B -> A returns B's lines between two equal versions of A.
--
-- Adds ONE read-only function: header, lines and receipt_version_v1 of the given receipts, all from the
-- snapshot of a single statement. The lines are exactly those the version hashes (source 'cukcuk');
-- lines from any other source are only counted, so the app can refuse that bill.
-- Reads only. No table, trigger, policy, existing function or grant is changed. The app without this
-- function keeps Status 2 orders unknown; the previous app never calls it. Either order is safe.
begin;
set local lock_timeout = '5s';

-- The line set below must stay the one receipt_version_v1 hashes (line endings ignored).
do $$ begin
 if to_regprocedure('table_operations_private.receipt_version_v1(bigint)') is null then
  raise exception 'tables_bill_evidence_dependency_missing';end if;
 if (select md5(replace(p.prosrc,E'\r\n',E'\n')) from pg_proc p
   where p.oid=to_regprocedure('table_operations_private.receipt_version_v1(bigint)')) is distinct from 'f3c2f7165bbb388acffb606a57f39179' then
  raise exception 'tables_bill_evidence_source_mismatch';end if;
end $$;

-- STABLE functions called here run on the calling statement's snapshot, so version, header and lines agree.
create function table_operations_private.bill_evidence_v1(p_receipts bigint[]) returns jsonb
language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'version',table_operations_private.receipt_version_v1(r.id),
  'ref_no',r.ref_no,'payment_status',r.payment_status,'is_canceled',r.is_canceled,'ref_date',r.ref_date,
  'receive_amount',r.receive_amount,'total_amount',r.total_amount,'final_amount',r.final_amount,'is_modified',r.is_modified,
  'item_count',r.raw_json->>'TotalItem',
  'other_lines',(select count(*) from public.pos_sales_receipt_lines o where o.receipt_id=r.id and o.source is distinct from 'cukcuk'),
  'lines',coalesce((select jsonb_agg(jsonb_build_object('item_id',l.item_id,'quantity',l.quantity,'unit_price',l.unit_price,
    'amount',l.amount,'discount_amount',l.discount_amount,'is_canceled',l.is_canceled,
    'order_detail_id',l.raw_json->>'OrderDetailID','addition_id',l.raw_json->>'InventoryItemAdditionID') order by l.id)
   from public.pos_sales_receipt_lines l where l.receipt_id=r.id and l.source='cukcuk'),'[]'::jsonb)) order by r.id),'[]'::jsonb)
 -- A board has at most a few such bills; more ids than its 27 tables is not a board request.
 from public.pos_sales_receipts r where r.source='cukcuk' and r.id=any(p_receipts) and cardinality(p_receipts)<=64
$$;
create function public.tables_bill_evidence_v1(p_receipts bigint[]) returns jsonb
language sql stable security invoker set search_path='' as $$
 select table_operations_private.bill_evidence_v1(p_receipts) $$;

revoke all on function table_operations_private.bill_evidence_v1(bigint[]),public.tables_bill_evidence_v1(bigint[])
 from public,anon,authenticated,service_role;
grant execute on function table_operations_private.bill_evidence_v1(bigint[]),public.tables_bill_evidence_v1(bigint[]) to service_role;
notify pgrst,'reload schema';
commit;
