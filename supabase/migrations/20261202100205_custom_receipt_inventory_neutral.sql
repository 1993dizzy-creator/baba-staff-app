begin;

-- A new, receipt-local proof only. Applied fingerprints and deduction audits are immutable.
alter table public.pos_sales_receipts
  add column inventory_deduction_custom_edit_baseline jsonb;

create function public.is_custom_receipt_inventory_line(p_line jsonb)
returns boolean language sql immutable parallel safe set search_path=pg_catalog as $$
  select coalesce(p_line->'ref_detail_type'='3'::jsonb,false)
    and coalesce(p_line->'inventory_item_type'='9'::jsonb,false)
    and coalesce(p_line->'is_option','false'::jsonb)<>'true'::jsonb
    and nullif(btrim(p_line->>'parent_ref_detail_id'),'') is null
    and nullif(btrim(p_line->>'item_id'),'') is null
    and nullif(btrim(p_line->>'item_code'),'') is null
    and nullif(btrim(p_line->'raw_json'->>'ParentID'),'') is null
    and nullif(btrim(p_line->'raw_json'->>'InventoryItemAdditionID'),'') is null
    and nullif(btrim(p_line->'raw_json'->>'InventoryItemAdditionId'),'') is null
    and nullif(btrim(p_line->'raw_json'->>'AdditionID'),'') is null
    and nullif(btrim(p_line->'raw_json'->>'AdditionId'),'') is null
    and nullif(btrim(p_line->'raw_json'->>'OptionID'),'') is null
    and nullif(btrim(p_line->'raw_json'->>'OptionId'),'') is null
    and nullif(btrim(p_line->'raw_json'->>'additionId'),'') is null;
$$;

-- Compare only inventory contracts, including option identity and type transitions.
-- Money/name/category changes remain financial edits. CUSTOM insertion/removal is neutral.
create function public.custom_receipt_inventory_projection(p_lines jsonb)
returns jsonb language sql immutable parallel safe set search_path=pg_catalog,public as $$
 select coalesce(jsonb_agg(x order by x::text),'[]'::jsonb) from (
  select jsonb_build_object(
    'ref',nullif(btrim(l->>'ref_detail_id'),''),
    'parent',nullif(btrim(l->>'parent_ref_detail_id'),''),
    'item',nullif(btrim(l->>'item_id'),''),'code',nullif(btrim(l->>'item_code'),''),
    'quantity',round((l->>'quantity')::numeric,6),
    'type',(l->>'ref_detail_type')::integer,'inventoryType',(l->>'inventory_item_type')::integer,
    'option',coalesce((l->>'is_option')::boolean,false),
    'excluded',coalesce((l->>'is_excluded')::boolean,false),
    'canceled',coalesce((l->>'is_canceled')::boolean,false),
    'rawParent',l->'raw_json'->>'ParentID',
    'optionIdentity',coalesce(nullif(btrim(l->'raw_json'->>'InventoryItemAdditionID'),''),
      nullif(btrim(l->'raw_json'->>'InventoryItemAdditionId'),''),nullif(btrim(l->'raw_json'->>'AdditionID'),''),
      nullif(btrim(l->'raw_json'->>'AdditionId'),''),nullif(btrim(l->'raw_json'->>'OptionID'),''),
      nullif(btrim(l->'raw_json'->>'OptionId'),''),nullif(btrim(l->'raw_json'->>'additionId'),''))) x
  from jsonb_array_elements(p_lines) l
  where not public.is_custom_receipt_inventory_line(l)
 ) normalized;
$$;
revoke all on function public.is_custom_receipt_inventory_line(jsonb),
 public.custom_receipt_inventory_projection(jsonb) from public,anon,authenticated;
grant execute on function public.is_custom_receipt_inventory_line(jsonb),
 public.custom_receipt_inventory_projection(jsonb) to service_role;

create function public.sales_custom_receipt_audit_lines(p_receipt_id bigint)
returns jsonb language sql stable set search_path=pg_catalog,public as $$
 select coalesce(jsonb_agg(jsonb_build_object(
   'id',l.id,'refDetailId',l.ref_detail_id,'itemName',l.item_name,
   'quantity',l.quantity,'unitPrice',l.unit_price,'taxRate',l.tax_rate,
   'salesCategory',case when l.raw_json->'appCustomItem'->>'salesCategory' in ('food','beverage')
     then l.raw_json->'appCustomItem'->>'salesCategory' else null end,
   'source',l.source) order by l.id),'[]'::jsonb)
 from public.pos_sales_receipt_lines l
 where l.receipt_id=p_receipt_id and l.is_excluded is not true
   and public.is_custom_receipt_inventory_line(to_jsonb(l));
$$;
revoke all on function public.sales_custom_receipt_audit_lines(bigint) from public,anon,authenticated;
grant execute on function public.sales_custom_receipt_audit_lines(bigint) to service_role;

-- Patch the existing atomic editor in place: preserve signature, grants, locking,
-- request idempotency, revisions, manual source, submitted stable refs and audit writes.
do $patch$
declare p record; b text; d text; start_at integer; end_at integer;
begin
 select oid,prosrc into strict p from pg_proc where oid=
 'public.admin_update_paid_sales_receipt(bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric)'::regprocedure;
 b:=replace(replace(p.prosrc,E'\r\n',E'\n'),E'\r',E'\n');
 start_at:=strpos(b,'  v_inventory_changed := exists (');
 end_at:=strpos(b,'  v_before := jsonb_build_object(');
 if start_at=0 or end_at<=start_at or strpos(b,'  v_inventory_changed boolean := false;')=0
   or strpos(b,'    inventory_deduction_reprocess_required=v_inventory_changed,')=0
   or strpos(b,'  for v_line in select value from jsonb_array_elements(p_lines) loop')=0
   or strpos(b,'  v_result := v_after || jsonb_build_object(')=0 then
   raise exception 'CUSTOM_RECEIPT_EDITOR_CONTRACT_MISMATCH';
 end if;
 b:=substr(b,1,start_at-1)||$replacement$
  select coalesce(jsonb_agg(jsonb_build_object(
    'item_id',item_id,'item_code',item_code,'ref_detail_id',ref_detail_id,
    'parent_ref_detail_id',parent_ref_detail_id,'quantity',quantity,
    'is_option',is_option,'is_excluded',is_excluded,'is_canceled',is_canceled,
    'ref_detail_type',ref_detail_type,'inventory_item_type',inventory_item_type,
    'raw_json',jsonb_strip_nulls(jsonb_build_object('ParentID',raw_json->'ParentID',
      'InventoryItemAdditionID',raw_json->'InventoryItemAdditionID','InventoryItemAdditionId',raw_json->'InventoryItemAdditionId',
      'AdditionID',raw_json->'AdditionID','AdditionId',raw_json->'AdditionId',
      'OptionID',raw_json->'OptionID','OptionId',raw_json->'OptionId','additionId',raw_json->'additionId'))) order by id),'[]'::jsonb)
  into v_custom_before from public.pos_sales_receipt_lines
  where receipt_id=p_receipt_id and is_excluded is not true;
  v_inventory_changed := public.custom_receipt_inventory_projection(v_custom_before)
    is distinct from public.custom_receipt_inventory_projection(p_lines);
  v_custom_baseline := null;
  if not v_inventory_changed and v_receipt.inventory_deduction_reprocess_required is not true
    and exists(select 1 from jsonb_array_elements(v_custom_before||p_lines) l
      where public.is_custom_receipt_inventory_line(l)) then
    v_custom_baseline := v_receipt.inventory_deduction_custom_edit_baseline;
    -- If inventory was processed since capture, start a fresh chain at this version.
    if v_custom_baseline is null or exists(
      select 1 from public.pos_inventory_deduction_receipts r where r.receipt_id=p_receipt_id
        and r.status='applied' and coalesce(r.applied_at,r.updated_at,r.created_at)>
          (v_custom_baseline->>'capturedAt')::timestamptz) then
      -- Include excluded lines in the v2 baseline exactly as the legacy hasher does.
      select coalesce(jsonb_agg(jsonb_build_object(
        'item_id',item_id,'item_code',item_code,'ref_detail_id',ref_detail_id,
        'parent_ref_detail_id',parent_ref_detail_id,'quantity',quantity,
        'is_option',is_option,'is_excluded',is_excluded,'is_canceled',is_canceled,
        'ref_detail_type',ref_detail_type,'inventory_item_type',inventory_item_type,
        'raw_json',jsonb_strip_nulls(jsonb_build_object('ParentID',raw_json->'ParentID',
          'InventoryItemAdditionID',raw_json->'InventoryItemAdditionID','InventoryItemAdditionId',raw_json->'InventoryItemAdditionId',
          'AdditionID',raw_json->'AdditionID','AdditionId',raw_json->'AdditionId',
          'OptionID',raw_json->'OptionID','OptionId',raw_json->'OptionId','additionId',raw_json->'additionId'))) order by id),'[]'::jsonb)
      into v_custom_all_before from public.pos_sales_receipt_lines where receipt_id=p_receipt_id;
      v_custom_baseline := jsonb_build_object('capturedAt',clock_timestamp(),
        'receipt',jsonb_build_object('id',v_receipt.id,'ref_id',v_receipt.ref_id,
          'source',v_receipt.source,'payment_status',v_receipt.payment_status,'is_canceled',v_receipt.is_canceled),
        'lines',v_custom_all_before);
    end if;
  end if;

$replacement$||substr(b,end_at);
 b:=replace(b,'  v_inventory_changed boolean := false;',
 E'  v_inventory_changed boolean := false;\n  v_custom_before jsonb;\n  v_custom_all_before jsonb;\n  v_custom_baseline jsonb;');
 b:=replace(b,'    inventory_deduction_reprocess_required=v_inventory_changed,',
 E'    inventory_deduction_reprocess_required=coalesce(v_receipt.inventory_deduction_reprocess_required,false) or v_inventory_changed,\n    inventory_deduction_custom_edit_baseline=v_custom_baseline,');
 b:=replace(b,'    inventory_deduction_processing_paused=false,',
 '    inventory_deduction_processing_paused=case when v_inventory_changed then false else v_receipt.inventory_deduction_processing_paused end,');
 b:=replace(b,'    inventory_deduction_processing_paused_at=null,',
 '    inventory_deduction_processing_paused_at=case when v_inventory_changed then null else v_receipt.inventory_deduction_processing_paused_at end,');
 b:=replace(b,'    inventory_deduction_processing_error=null,',
 '    inventory_deduction_processing_error=case when v_inventory_changed then null else v_receipt.inventory_deduction_processing_error end,');
 b:=replace(b,'    inventory_deduction_auto_eligible_at=v_now,',
 '    inventory_deduction_auto_eligible_at=case when v_inventory_changed then v_now else v_receipt.inventory_deduction_auto_eligible_at end,');
 b:=replace(b,'    inventory_deduction_last_checked_at=null,',
 '    inventory_deduction_last_checked_at=case when v_inventory_changed then null else v_receipt.inventory_deduction_last_checked_at end,');
 b:=replace(b,'    inventory_deduction_pending_fingerprint=null,',
 '    inventory_deduction_pending_fingerprint=case when v_inventory_changed then null else v_receipt.inventory_deduction_pending_fingerprint end,');
 b:=replace(b,'    inventory_deduction_pending_status=null,',
 '    inventory_deduction_pending_status=case when v_inventory_changed then null else v_receipt.inventory_deduction_pending_status end,');
 b:=replace(b,'  for v_line in select value from jsonb_array_elements(p_lines) loop',
 E'  v_before := v_before || jsonb_build_object(''customLines'',public.sales_custom_receipt_audit_lines(p_receipt_id));\n  for v_line in select value from jsonb_array_elements(p_lines) loop');
 b:=replace(b,'  v_result := v_after || jsonb_build_object(',
 E'  v_after := v_after || jsonb_build_object(''customLines'',public.sales_custom_receipt_audit_lines(p_receipt_id));\n  v_result := v_after || jsonb_build_object(');
 d:=pg_get_functiondef(p.oid);execute replace(d,p.prosrc,b);
end;
$patch$;

-- SQL Keg summaries share the same explicit CUSTOM exclusion as the TS paths.
do $keg$
declare p record; b text;
begin
 select oid,prosrc into strict p from pg_proc where oid=
 'public.calculate_inventory_keg_sales(bigint,timestamptz,timestamptz)'::regprocedure;
 b:=replace(p.prosrc,'and coalesce(line.is_option, false) = false',
 'and not public.is_custom_receipt_inventory_line(to_jsonb(line)) and coalesce(line.is_option, false) = false');
 if b=p.prosrc then raise exception 'CUSTOM_RECEIPT_KEG_CONTRACT_MISMATCH';end if;
 execute replace(pg_get_functiondef(p.oid),p.prosrc,b);
end;
$keg$;

-- API preflight for CUSTOM writes only; ordinary receipt operations need no probe.
create function public.sales_custom_receipt_contract_version()
returns integer language sql immutable set search_path=pg_catalog as $$ select 1; $$;
revoke all on function public.sales_custom_receipt_contract_version() from public,anon,authenticated;
grant execute on function public.sales_custom_receipt_contract_version() to service_role;
notify pgrst, 'reload schema';
commit;
