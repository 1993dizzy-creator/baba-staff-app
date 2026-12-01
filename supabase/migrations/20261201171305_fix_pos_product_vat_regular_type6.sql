begin;

-- BABA-POS-VAT-01-FIX. Apply after 20261201163439.
-- Preserve that migration and all existing evidence, review history and grants.
-- InventoryItemType=6 also describes ordinary catalog sales; it is not an option
-- discriminator. Keep RefDetailType=1, is_option=false, no parent, and exact
-- branch/catalog identity requirements instead of excluding the whole type.
create or replace function public.observe_pos_product_vat(p_lines jsonb) returns integer
language plpgsql security invoker set search_path = public, pg_temp as $$
declare v_count integer;
begin
  -- Only the already fetched native POS lines, with exact branch + stable ID
  -- mapping. Codes/names alone never establish a product's VAT.
  with candidates as (
    select p.id product_id, r.ref_id, r.ref_date,
      array_agg(distinct l.tax_rate order by l.tax_rate) rates,
      bool_and(coalesce(l.quantity > 0 and l.final_amount > 0 and not coalesce(l.is_canceled,true)
        and l.payment_status = 3 and l.tax_rate between 0 and 100
        and l.ref_detail_type = 1
        and l.tax_rate = coalesce(l.raw_json->>'TaxRate',l.raw_json->>'taxRate')::numeric,false)) eligible
    from jsonb_to_recordset(p_lines) as l(source text, receipt_ref_id text,
      item_id text, item_code text, tax_rate numeric, quantity numeric,
      final_amount numeric, is_option boolean, parent_ref_detail_id text,
      is_canceled boolean, payment_status integer, ref_detail_type integer,
      inventory_item_type integer, raw_json jsonb)
    join public.pos_sales_receipts r on r.source='cukcuk' and r.ref_id=l.receipt_ref_id
    join public.pos_products p on p.source='cukcuk' and p.branch_id=r.branch_id
      and p.pos_item_id=l.item_id and p.is_active=true
    where l.source='cukcuk' and r.is_modified is not true
      and r.is_canceled=false and r.payment_status=3 and r.ref_date is not null
      and l.is_option=false and l.parent_ref_detail_id is null
      and (l.item_code is null or p.item_code=l.item_code)
      and not exists (select 1 from public.pos_products duplicate
        where duplicate.source=p.source and duplicate.branch_id=p.branch_id
          and duplicate.pos_item_id=p.pos_item_id and duplicate.id<>p.id)
    group by p.id,r.ref_id,r.ref_date
  ), saved as (
    insert into public.pos_product_vat_evidence(product_id,receipt_ref_id,observed_at,rates)
    select product_id,ref_id,ref_date,rates from candidates where eligible
    on conflict(product_id,receipt_ref_id) do update
      set rates=excluded.rates, observed_at=excluded.observed_at,captured_at=now()
    returning product_id
  ) select count(*) into v_count from saved;

  update public.pos_products p set tax_rate_conflict=true
  where p.source='cukcuk' and p.pos_item_id in
    (select value->>'item_id' from jsonb_array_elements(p_lines))
  and exists(select 1 from public.pos_product_vat_evidence e
    where e.product_id=p.id and e.observed_at>coalesce(p.tax_rate_updated_at,'-infinity')
      and (cardinality(e.rates)<>1 or p.tax_rate is null or e.rates[1]<>p.tax_rate))
    and p.tax_rate_conflict is not true;
  return v_count;
end $$;

commit;
