begin;

-- Preserve the existing v2 input before a native custom line changes. The
-- preview verifies this evidence against successful deduction history; it
-- never treats the presence of a baseline alone as proof of neutrality.
create function public.pos_capture_custom_inventory_baseline()
returns trigger language plpgsql set search_path=pg_catalog,public as $$
declare
  v_line public.pos_sales_receipt_lines%rowtype;
  v_receipt public.pos_sales_receipts%rowtype;
  v_lines jsonb;
  v_applied_at timestamptz;
begin
  if tg_op = 'DELETE' then v_line := old; else v_line := new; end if;
  if v_line.receipt_id is null or v_line.source is distinct from 'cukcuk'
     or v_line.ref_detail_type is distinct from 3
     or v_line.inventory_item_type is distinct from 9 then
    return v_line;
  end if;
  if not public.is_custom_receipt_inventory_line(to_jsonb(v_line)) then return v_line; end if;

  if tg_op = 'UPDATE' then
    if old.receipt_id is distinct from new.receipt_id or old.source is distinct from new.source
       or not public.is_custom_receipt_inventory_line(to_jsonb(old)) then return new; end if;
    if row(old.ref_detail_id, old.quantity, old.is_excluded, old.is_canceled)
       is not distinct from row(new.ref_detail_id, new.quantity, new.is_excluded, new.is_canceled) then return new; end if;
  end if;

  select * into v_receipt from public.pos_sales_receipts
  where id=v_line.receipt_id and source='cukcuk' and is_modified is not true
    and payment_status=3 and is_canceled is not true
    and inventory_deduction_reprocess_required is not true
  for no key update;
  if not found then return v_line; end if;

  select max(coalesce(applied_at,updated_at,created_at)) into v_applied_at
  from public.pos_inventory_deduction_receipts where receipt_id=v_receipt.id and status='applied';
  if v_applied_at is null or v_applied_at <=
     (v_receipt.inventory_deduction_custom_edit_baseline->>'capturedAt')::timestamptz then
    return v_line;
  end if;

  -- All rows (including excluded rows) participate in the original v2 hash.
  select coalesce(jsonb_agg(jsonb_build_object(
    'item_id',item_id,'item_code',item_code,'ref_detail_id',ref_detail_id,
    'parent_ref_detail_id',parent_ref_detail_id,'quantity',quantity,
    'is_option',is_option,'is_excluded',is_excluded,'is_canceled',is_canceled,
    'ref_detail_type',ref_detail_type,'inventory_item_type',inventory_item_type,
    'raw_json',jsonb_strip_nulls(jsonb_build_object('ParentID',raw_json->'ParentID',
      'InventoryItemAdditionID',raw_json->'InventoryItemAdditionID','InventoryItemAdditionId',raw_json->'InventoryItemAdditionId',
      'AdditionID',raw_json->'AdditionID','AdditionId',raw_json->'AdditionId',
      'OptionID',raw_json->'OptionID','OptionId',raw_json->'OptionId','additionId',raw_json->'additionId')))
    order by id),'[]'::jsonb) into v_lines
  from public.pos_sales_receipt_lines where receipt_id=v_receipt.id;

  update public.pos_sales_receipts set inventory_deduction_custom_edit_baseline=jsonb_build_object(
    'capturedAt',clock_timestamp(),
    'receipt',jsonb_build_object('id',v_receipt.id,'ref_id',v_receipt.ref_id,'source',v_receipt.source,
      'payment_status',v_receipt.payment_status,'is_canceled',v_receipt.is_canceled),
    'lines',v_lines)
  where id=v_receipt.id;
  return v_line;
end;
$$;

revoke all on function public.pos_capture_custom_inventory_baseline() from public,anon,authenticated;
grant execute on function public.pos_capture_custom_inventory_baseline() to service_role;

create trigger pos_capture_custom_inventory_baseline
before insert or update or delete on public.pos_sales_receipt_lines
for each row execute function public.pos_capture_custom_inventory_baseline();

-- The reliable ingestion bundle is optional. If installed, preserve its
-- private function identity and its existing publish and reconciliation flow.
do $patch$
declare
  v_target regprocedure := to_regprocedure('pos_ingest_private.publish(jsonb,bigint)');
  v_definition text;
  v_declaration constant text := E'\nbegin\n  if v_id is not null and exists';
  v_receipt_write constant text := '  v_id:=pos_ingest_private.write_projection(''pos_sales_receipts'',p_payload->''receipt'',v_id);';
  v_queue_update constant text := '  update public.pos_sales_receipts set inventory_deduction_auto_eligible_at=clock_timestamp(),';
  v_return constant text := E' where id=v_id;\n  return v_id;';
begin
  if v_target is null then
    return;
  end if;

  v_definition := replace(pg_get_functiondef(v_target), E'\r\n', E'\n');
  if strpos(v_definition,v_declaration)=0 or strpos(v_definition,v_receipt_write)=0
     or strpos(v_definition,v_queue_update)=0
     or strpos(v_definition,v_return)=0 then
    raise exception 'CUSTOM_RECEIPT_RELIABLE_PUBLISH_CONTRACT_MISMATCH';
  end if;

  v_definition := replace(v_definition,v_declaration,$declaration$
  v_before_receipt public.pos_sales_receipts%rowtype;
  v_before_inventory jsonb;
  v_before_custom jsonb;
  v_after_inventory jsonb;
  v_after_custom jsonb;
  v_custom_only boolean := false;
begin
  if v_id is not null then
    select * into v_before_receipt from public.pos_sales_receipts where id=v_id for no key update;
  end if;
  if v_id is not null and exists$declaration$);

  v_definition := replace(v_definition,v_receipt_write,$before$  if v_before_receipt.source='cukcuk' and (
    exists (select 1 from jsonb_array_elements(p_payload->'lines') incoming
            where incoming->>'source'='cukcuk' and public.is_custom_receipt_inventory_line(incoming))
    or exists (select 1 from public.pos_sales_receipt_lines l
               where l.receipt_id=v_id and l.source='cukcuk'
                 and l.ref_detail_type=3 and l.inventory_item_type=9)
  ) then
    select jsonb_build_array(
             public.custom_receipt_inventory_projection(coalesce(jsonb_agg(line),'[]')),
             coalesce(jsonb_agg(line order by id) filter (where is_custom and source is distinct from 'cukcuk'),'[]')),
           pos_ingest_private.source_comparable(
             coalesce(jsonb_agg(line order by id) filter (where is_custom and source='cukcuk'),'[]'))
    into v_before_inventory,v_before_custom
    from (select id,source,to_jsonb(l)-'synced_at'-'updated_at' as line,
                 public.is_custom_receipt_inventory_line(to_jsonb(l)) as is_custom
          from public.pos_sales_receipt_lines l where receipt_id=v_id) lines;
  end if;
  v_id:=pos_ingest_private.write_projection('pos_sales_receipts',p_payload->'receipt',v_id);$before$);

  v_definition := replace(v_definition,v_queue_update,$queue$  if v_before_inventory is not null and exists (
    select 1 from public.pos_sales_receipts r where r.id=v_id and r.source='cukcuk'
      and r.ref_id is not distinct from v_before_receipt.ref_id
      and r.payment_status is not distinct from v_before_receipt.payment_status
      and r.is_canceled is not distinct from v_before_receipt.is_canceled
  ) then
    select jsonb_build_array(
             public.custom_receipt_inventory_projection(coalesce(jsonb_agg(line),'[]')),
             coalesce(jsonb_agg(line order by id) filter (where is_custom and source is distinct from 'cukcuk'),'[]')),
           pos_ingest_private.source_comparable(
             coalesce(jsonb_agg(line order by id) filter (where is_custom and source='cukcuk'),'[]'))
    into v_after_inventory,v_after_custom
    from (select id,source,to_jsonb(l)-'synced_at'-'updated_at' as line,
                 public.is_custom_receipt_inventory_line(to_jsonb(l)) as is_custom
          from public.pos_sales_receipt_lines l where receipt_id=v_id) lines;

    v_custom_only := v_before_inventory=v_after_inventory
      and v_before_custom is distinct from v_after_custom;
  end if;

  if not v_custom_only then
    update public.pos_sales_receipts set inventory_deduction_auto_eligible_at=clock_timestamp(),$queue$);
  v_definition := replace(v_definition,v_return,E' where id=v_id;\n  end if;\n  return v_id;');
  execute v_definition;
end;
$patch$;

commit;
