begin;

alter table public.pos_products
  add column if not exists tax_rate_source text,
  add column if not exists tax_rate_updated_at timestamptz,
  add column if not exists tax_rate_conflict boolean default false;

-- Evidence is separate from sales/accounting rows. No historical backfill.
create table public.pos_product_vat_evidence (
  id bigint generated always as identity primary key,
  product_id bigint not null references public.pos_products(id),
  receipt_ref_id text not null,
  observed_at timestamptz not null,
  rates numeric[] not null,
  captured_at timestamptz not null default now(),
  unique(product_id, receipt_ref_id)
);
create index on public.pos_product_vat_evidence(product_id, observed_at desc);
create table public.pos_product_vat_reviews (
  id bigint generated always as identity primary key,
  product_id bigint not null references public.pos_products(id),
  previous_rate numeric,
  confirmed_rate numeric not null,
  evidence_ids bigint[] not null,
  reviewed_by text not null,
  review_note text not null,
  reviewed_at timestamptz not null default now()
);
alter table public.pos_product_vat_evidence enable row level security;
alter table public.pos_product_vat_reviews enable row level security;
revoke all on public.pos_product_vat_evidence, public.pos_product_vat_reviews from anon, authenticated;
grant select, insert, update on public.pos_product_vat_evidence to service_role;
grant select, insert on public.pos_product_vat_reviews to service_role;
grant usage, select on sequence public.pos_product_vat_evidence_id_seq, public.pos_product_vat_reviews_id_seq to service_role;

create function public.observe_pos_product_vat(p_lines jsonb) returns integer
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
        and l.ref_detail_type = 1 and coalesce(l.inventory_item_type,0) <> 6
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

-- GPT/Owner review entry point; never invoked automatically by ingestion.
-- Two newest distinct receipts must agree; a mixed-rate receipt blocks review.
create function public.confirm_pos_product_vat(
  p_product_id bigint, p_rate numeric, p_expected_rate numeric,
  p_expected_updated_at timestamptz, p_actor text, p_note text
) returns void language plpgsql security invoker set search_path = public, pg_temp as $$
declare v_product public.pos_products; v_ids bigint[]; v_agree boolean; v_since timestamptz;
begin
  select * into strict v_product from public.pos_products where id=p_product_id for update;
  if v_product.tax_rate is distinct from p_expected_rate
    or v_product.tax_rate_updated_at is distinct from p_expected_updated_at then
    raise exception 'vat_review_stale';
  end if;
  if p_rate is null or p_rate<0 or p_rate>100 or nullif(trim(p_actor),'') is null
    or nullif(trim(p_note),'') is null then raise exception 'vat_review_invalid'; end if;
  select array_agg(id), bool_and(rates=array[p_rate]), min(observed_at) into v_ids,v_agree,v_since
  from (select e.* from public.pos_product_vat_evidence e
    join public.pos_sales_receipts r on r.source='cukcuk' and r.ref_id=e.receipt_ref_id
    where e.product_id=p_product_id and r.is_modified is not true
      and r.is_canceled=false and r.payment_status=3
      and e.observed_at>coalesce(v_product.tax_rate_updated_at,'-infinity')
    order by e.observed_at desc,e.id desc limit 2) recent;
  if cardinality(v_ids) is distinct from 2 or v_agree is not true then
    raise exception 'vat_review_insufficient_or_mixed';
  end if;
  if exists(select 1 from public.pos_product_vat_evidence e
    where e.product_id=p_product_id and e.observed_at>=v_since
      and e.rates<>array[p_rate]) then raise exception 'vat_review_insufficient_or_mixed'; end if;
  insert into public.pos_product_vat_reviews(product_id,previous_rate,confirmed_rate,evidence_ids,reviewed_by,review_note)
    values(p_product_id,v_product.tax_rate,p_rate,v_ids,p_actor,p_note);
  update public.pos_products set tax_rate=p_rate,tax_rate_source='receipt_confirmed',
    tax_rate_updated_at=now(),tax_rate_conflict=false,updated_at=now() where id=p_product_id;
end $$;

-- Catalog responses have no receipt-effective timestamp. They cannot overwrite
-- any established/manual rate. Explicit review changes its source/watermark.
create function public.protect_confirmed_pos_product_vat() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if old.tax_rate_source is not null and new.tax_rate is distinct from old.tax_rate
    and new.tax_rate_source is not distinct from old.tax_rate_source
    and new.tax_rate_updated_at is not distinct from old.tax_rate_updated_at then
    new.tax_rate=old.tax_rate;
    new.tax_name=old.tax_name;
    new.tax_amount=old.tax_amount;
  end if;
  return new;
end $$;
create trigger protect_confirmed_pos_product_vat before update on public.pos_products
  for each row execute function public.protect_confirmed_pos_product_vat();
revoke all on function public.observe_pos_product_vat(jsonb),
  public.confirm_pos_product_vat(bigint,numeric,numeric,timestamptz,text,text),
  public.protect_confirmed_pos_product_vat() from public,anon,authenticated;
grant execute on function public.observe_pos_product_vat(jsonb),
  public.confirm_pos_product_vat(bigint,numeric,numeric,timestamptz,text,text) to service_role;
commit;
