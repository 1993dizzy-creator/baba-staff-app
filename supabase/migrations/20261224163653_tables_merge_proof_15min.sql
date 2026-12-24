-- BABA-TABLE-HOME-01-PARTIAL-FIX-02. NOT APPLIED: production apply needs separate approval.
-- Apply right AFTER 20261224161754_tables_display_evidence (the body check below enforces it), and
-- after the matching app is live: that app accepts a 30 or a 15 minute window, the previous app only
-- 30 (with this migration it would keep payments blue: safe, but no automatic return).
--
-- 1. Execution eligibility of merges proven only at payment ("BAR6, 8", receipt 2601008326): the
--    collector closed the vanished order by its target's single paid receipt, menu and amount equal,
--    but never saw a link before payment. evidence_v1 now accepts such a receipt for exactly the
--    tables it names, through merge_proof_receipt_v1. Every other condition of evidence_v1 and the
--    locked revalidation of confirm_v1 / observe_payments_v1 stay. #8885 shapes (the receipt does not
--    name the members' tables), pending, quarantined and unproven merges stay locked.
-- 2. A newer canceled or unproven composite receipt never revives an older payment of its tables.
-- 3. Automatic return to normal: 15 minutes (was 30) after the unchanged stored first_verified_at.
--    No stored observation is rewritten; the policy starts with this function body.
-- 4. The two order invalidation hooks judge the row a transaction commits. The collector re-inserts
--    every order without its closure and restores the closure later in the same transaction; judged
--    row by row, that step ended every timer and cleaning of a merged payment at each 5-minute run.
--    A committed change still invalidates for good, also when it is reverted later. For events of a
--    merged payment that includes what its proof reads outside the epoch: last listed table, links,
--    quarantine, the collector's evidence hash, and receipts of the merged orders themselves.
-- 5. The collector's own conditions for keeping a merge closed now also gate the keys: the surviving
--    order has this single active receipt, no merged order has one of its own (under any table name),
--    and the receipt still has the content the collector proved. Between a receipt change and the
--    next collection the keys stay closed. The collector and its rules are not touched.
-- Keys, epochs and observations of ordinary payments and of linked merges are byte-identical.
begin;
set local lock_timeout = '5s';

do $$ declare f record; begin
 if to_regprocedure('pos_open_orders_private.merge_table_tokens_v1(text)') is null
  or to_regprocedure('pos_open_orders_private.merge_receipt_menu_v2(jsonb)') is null or to_regprocedure('pos_open_orders_private.merge_zero_v1(jsonb)') is null
  or to_regprocedure('table_operations_private.merge_link_receipt_v1(text,date,bigint,text)') is null then
  raise exception 'tables_merge_proof_dependency_missing';end if;
 for f in select * from (values
  ('table_operations_private.evidence_v1(text,date,uuid)','3354d9028216f333ce3f8df2cb7a096d'),
  ('table_operations_private.auto_context_v1(text,date,uuid)','754b1193d3f7e1abf38e835e3951993b'),
  ('table_operations_private.merged_payment_display_v1(text,date)','5c605c9a64a453bcab20f47f619be62f'),
  ('table_operations_private.invalidate_order_v1()','f771d465346fa53788721e827c6c0664'),
  ('table_operations_private.auto_invalidate_order_v1()','0b7596e84dc282c871798dad60a3fa5c'),
  ('table_operations_private.invalidate_receipt_v1()','d4b247c28a596d72f7184b8bb2e605a5'),
  ('table_operations_private.auto_invalidate_receipt_v1()','a1da5dc23187e926ead117c39f5551fe')) v(signature,body_md5) loop
  if to_regprocedure(f.signature) is null or (select md5(replace(p.prosrc,E'\r\n',E'\n')) from pg_proc p
    where p.oid=to_regprocedure(f.signature)) is distinct from f.body_md5 then
   raise exception 'tables_merge_proof_source_mismatch: %',f.signature;end if;
 end loop;
end $$;

-- True when p_receipt is the single paid receipt that closed a proof-only merge and p_table is one of
-- the tables its composite TableName names, with every named table explained: a catalog table that is
-- the single table of an order this receipt closed, except at most one, the surviving order's own.
-- The receipt must still be the plain bill the collector proved: closure_evidence_hash is recomputed
-- exactly as commit_merge_v1 does.
create function table_operations_private.merge_proof_receipt_v1(p_scope text,p_day date,p_receipt bigint,p_table text)
returns boolean language sql stable set search_path='' as $$
 select exists(select 1 from public.pos_sales_receipts x
  cross join lateral (select pos_open_orders_private.merge_table_tokens_v1(x.raw_json->>'TableName') names,
   lower(nullif(btrim(x.raw_json->>'OrderId'),'')) target) k
  cross join lateral (select pos_open_orders_private.merge_receipt_menu_v2(x.raw_json) menu) b
  where x.id=p_receipt and x.source='cukcuk' and x.branch_id=split_part(p_scope,':',2) and x.business_date=p_day
   and x.payment_status=3 and x.is_canceled=false and x.ref_date<=statement_timestamp()
   and k.target is not null and cardinality(k.names)>1 and b.menu is not null and coalesce(x.discount_amount,0)=0
   and pos_open_orders_private.merge_zero_v1(x.raw_json->'DiscountAmount') and pos_open_orders_private.merge_zero_v1(x.raw_json->'PromotionAmount')
   and pos_open_orders_private.merge_zero_v1(x.raw_json->'PromotionItemsAmount')
   and exists(select 1 from unnest(k.names) t where lower(t)=lower(p_table))
   -- The surviving order itself: present, not canceled, merged away or quarantined, and its last
   -- listed table (when known) is one of the named tables.
   and exists(select 1 from pos_open_orders_private.orders s where s.scope=p_scope and s.business_date=p_day
    and lower(s.order_id)=k.target and s.status is distinct from 5 and s.quarantined_at is null
    and s.closure_merged_into_order_id is null and s.merge_target_order_id is null and s.order_date<=x.ref_date
    and (coalesce(s.table_name,s.last_table_name) is null or not exists(
     select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(coalesce(s.table_name,s.last_table_name))) t
     where not exists(select 1 from unnest(k.names) n where lower(n)=lower(t)))))
   -- At least one member was closed without a prior link, and every order merged into the target is
   -- closed by this receipt, sat at one of the named tables and started before the payment.
   and exists(select 1 from pos_open_orders_private.orders m where m.scope=p_scope and m.business_date=p_day
    and m.closure_receipt_id=x.id and lower(m.closure_merged_into_order_id)=k.target
    and m.merge_target_order_id is distinct from m.closure_merged_into_order_id)
   and not exists(select 1 from pos_open_orders_private.orders m where m.scope=p_scope and m.business_date=p_day
    and (m.closure_receipt_id=x.id or lower(m.closure_merged_into_order_id)=k.target or lower(m.merge_target_order_id)=k.target)
    and (m.closure_receipt_id is distinct from x.id or lower(m.closure_merged_into_order_id) is distinct from k.target
     or m.quarantined_at is not null or m.order_date>x.ref_date
     or not exists(select 1 from unnest(k.names) n where lower(n)=lower(btrim(m.table_name)))))
   and (select count(*)>0 and bool_and(m.closure_evidence_hash is not distinct from md5(concat_ws('|',x.id::text,k.target,x.branch_id,
     x.business_date::text,trim_scale(x.total_amount)::text,b.menu::text,g.members::text))) from pos_open_orders_private.orders m
    cross join (select jsonb_agg(n.order_id order by n.order_id) members from pos_open_orders_private.orders n
     where n.scope=p_scope and n.business_date=p_day and n.closure_receipt_id=x.id) g
    where m.scope=p_scope and m.business_date=p_day and m.closure_receipt_id=x.id)
   and not exists(select 1 from unnest(k.names) n where not exists(select 1 from table_operations_private.catalog c
    where c.branch_id=x.branch_id and lower(c.table_name)=lower(n)))
   and (select count(*) from unnest(k.names) n where not exists(select 1 from pos_open_orders_private.orders m
    where m.scope=p_scope and m.business_date=p_day and m.closure_receipt_id=x.id and lower(btrim(m.table_name))=lower(n)))<=1)
$$;
revoke all on function table_operations_private.merge_proof_receipt_v1(text,date,bigint,text) from public,anon,authenticated,service_role;

-- Receipt evidence against a merge closed by p_receipt, as the collector judges it (business day and the
-- next, any table name): a second active receipt of the surviving order, or an active receipt of a
-- merged order. One canceled later, or a changed state of p_receipt itself, needs a later collection
-- run (closure_confirmed_at) before the merge counts again. A bill first stored as canceled has no
-- status_changed_at and never was such evidence.
create function table_operations_private.merge_receipt_conflict_v1(p_scope text,p_day date,p_receipt bigint)
returns boolean language sql stable set search_path='' as $$
 with closed as (select lower(m.order_id) order_id,lower(m.closure_merged_into_order_id) target,m.closure_confirmed_at confirmed
   from pos_open_orders_private.orders m where m.scope=p_scope and m.business_date=p_day
    and m.closure_receipt_id=p_receipt and m.closure_merged_into_order_id is not null)
 select exists(select 1 from closed) and exists(select 1 from (
   select x.id,lower(btrim(x.raw_json->>'OrderId')) order_id,x.status_changed_at changed,
    x.is_canceled is not true and (x.payment_status is null or x.payment_status not in(4,5)) active
   from public.pos_sales_receipts x where x.source='cukcuk' and x.business_date in(p_day,p_day+1)) x
  join closed m on x.order_id in(m.order_id,m.target)
  where x.active and x.id<>p_receipt or x.changed>m.confirmed and (x.id=p_receipt or x.order_id=m.order_id))
$$;
revoke all on function table_operations_private.merge_receipt_conflict_v1(text,date,bigint) from public,anon,authenticated,service_role;

-- Whether a stored cleaning or timer rests on a merge that no longer qualifies: its own merged
-- payment, or an earlier proof-only merge of its table. Only merged orders in its epoch are read.
create function table_operations_private.merged_event_void_v1(p_scope text,p_day date,p_table text,p_receipt bigint,p_epoch jsonb)
returns boolean language sql stable set search_path='' as $$
 select exists(select 1 from (select distinct (v->>4)::bigint receipt from jsonb_array_elements(p_epoch) v
    where v->>0<>'quarantined' and jsonb_typeof(v->4)='number' and jsonb_typeof(v->5)='string') m
  where case when m.receipt=p_receipt then table_operations_private.merge_receipt_conflict_v1(p_scope,p_day,m.receipt)
     or not (table_operations_private.merge_link_receipt_v1(p_scope,p_day,m.receipt,p_table)
      or table_operations_private.merge_proof_receipt_v1(p_scope,p_day,m.receipt,p_table))
   when exists(select 1 from pos_open_orders_private.orders o where o.scope=p_scope and o.business_date=p_day
     and o.closure_receipt_id=m.receipt and lower(btrim(o.table_name))=lower(p_table)
     and o.merge_target_order_id is distinct from o.closure_merged_into_order_id)
    then table_operations_private.merge_receipt_conflict_v1(p_scope,p_day,m.receipt)
     or not table_operations_private.merge_proof_receipt_v1(p_scope,p_day,m.receipt,p_table)
   else false end)
$$;
revoke all on function table_operations_private.merged_event_void_v1(text,date,text,bigint,jsonb) from public,anon,authenticated,service_role;

create or replace function table_operations_private.evidence_v1(p_scope text,p_day date,p_table uuid) returns jsonb
language plpgsql stable set search_path='' as $$
declare c table_operations_private.catalog%rowtype; r public.pos_sales_receipts%rowtype; epoch jsonb; linked boolean; v_merged bigint[];
begin
 select * into c from table_operations_private.catalog where table_id=p_table and branch_id=split_part(p_scope,':',2);
 if not found then return null;end if;
 -- Receipts that closed a merge on this day: the only ones a composite TableName can qualify for.
 -- Never null: null and(...) would still run the proofs for every receipt.
 select coalesce(array_agg(distinct o.closure_receipt_id),'{}') into v_merged from pos_open_orders_private.orders o
  where o.scope=p_scope and o.business_date=p_day and o.closure_merged_into_order_id is not null;
 select * into r from public.pos_sales_receipts p where source='cukcuk' and branch_id=c.branch_id and business_date=p_day
  and payment_status=3 and is_canceled=false
  and (lower(btrim(raw_json->>'TableName'))=lower(c.table_name)
   or p.id=any(v_merged) and (table_operations_private.merge_link_receipt_v1(p_scope,p_day,p.id,c.table_name)
    or table_operations_private.merge_proof_receipt_v1(p_scope,p_day,p.id,c.table_name)))
  order by ref_date desc nulls last,id desc limit 1;
 if not found or r.ref_date is null or r.ref_date>statement_timestamp() or r.final_amount is null or r.final_amount<0
  or public.store_business_date_for_timestamp_v1(r.ref_date)::date<>p_day
  or nullif(btrim(r.raw_json->>'OrderId'),'') is null then return null;end if;
 linked:=lower(btrim(r.raw_json->>'TableName')) is distinct from lower(c.table_name);
 if linked and table_operations_private.merge_receipt_conflict_v1(p_scope,p_day,r.id) then return null;end if;
 -- A newer receipt with a composite TableName naming this table (canceled, or not proven above) is
 -- the latest fact here: an older payment is never revived. After a merged payment the same holds
 -- for any newer receipt of this table.
 if exists(select 1 from public.pos_sales_receipts x where x.source='cukcuk' and x.branch_id=c.branch_id and x.business_date=p_day
  and x.id<>r.id and (x.ref_date is null or (x.ref_date,x.id)>(r.ref_date,r.id))
  and (linked or cardinality(pos_open_orders_private.merge_table_tokens_v1(x.raw_json->>'TableName'))>1)
  and exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(x.raw_json->>'TableName')) t where lower(t)=lower(c.table_name))) then
  return null;end if;
 -- A proof-only merge membership blocks physical cleaning, including a surviving receipt whose
 -- TableName points at a different physical table (#8885 shape), unless its own receipt names this
 -- table and proves the whole merge, and was paid no later than r. Verified link history does not.
 if exists(select 1 from pos_open_orders_private.orders o where o.scope=p_scope and o.business_date=p_day
  and o.closure_merged_into_order_id is not null and (o.closure_receipt_id=r.id or lower(btrim(o.table_name))=lower(c.table_name))
  and o.merge_target_order_id is distinct from o.closure_merged_into_order_id
  and not (table_operations_private.merge_proof_receipt_v1(p_scope,p_day,o.closure_receipt_id,c.table_name)
   and not table_operations_private.merge_receipt_conflict_v1(p_scope,p_day,o.closure_receipt_id)
   and exists(select 1 from public.pos_sales_receipts x where x.id=o.closure_receipt_id and x.ref_date<=r.ref_date))) then return null;end if;
 if exists(select 1 from public.pos_sales_receipts x where x.source='cukcuk' and x.branch_id=c.branch_id
  and x.business_date between p_day and p_day+1 and x.is_canceled is not true and (x.payment_status is null or x.payment_status not in(4,5))
  and (lower(btrim(x.raw_json->>'TableName'))=lower(c.table_name) or lower(btrim(x.raw_json->>'OrderId'))=lower(btrim(r.raw_json->>'OrderId'))
   or exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(x.raw_json->>'TableName')) t where lower(t)=lower(c.table_name)))
  and (x.payment_status is distinct from 3 or x.is_canceled is distinct from false or nullif(btrim(x.raw_json->>'OrderId'),'') is null
    or (select count(*) from public.pos_sales_receipts y where y.source='cukcuk' and y.branch_id=c.branch_id
       and y.business_date between p_day and p_day+1 and lower(btrim(y.raw_json->>'OrderId'))=lower(btrim(x.raw_json->>'OrderId'))
       and y.is_canceled is not true and (y.payment_status is null or y.payment_status not in(4,5)))<>1)) then return null;end if;
 -- An unconverted current order at this table blocks. A retained paid order is history, and so is
 -- an order merged into another by a verified link closed by a valid paid receipt.
 -- A quarantined order is superseded only by the receipt's own clearly newer order.
 if exists(select 1 from pos_open_orders_private.orders o where o.scope=p_scope and o.business_date=p_day
   and (lower(btrim(o.table_name))=lower(c.table_name)
    or exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(o.table_name)) t where lower(t)=lower(c.table_name)))
   and o.status is distinct from 5
   and not exists(select 1 from public.pos_sales_receipts x where x.source='cukcuk' and x.branch_id=c.branch_id
    and x.business_date between p_day and p_day+1 and lower(btrim(x.raw_json->>'OrderId'))=lower(o.order_id)
    and x.payment_status=3 and x.is_canceled=false and x.ref_date>=o.order_date)
   -- Proof-only members of this table were all proven above.
   and not (o.closure_merged_into_order_id is not null and o.merge_target_order_id is distinct from o.closure_merged_into_order_id)
   and not (o.merge_target_order_id is not null and o.closure_merged_into_order_id=o.merge_target_order_id
    and exists(select 1 from public.pos_sales_receipts x where x.id=o.closure_receipt_id and x.source='cukcuk' and x.branch_id=c.branch_id
     and x.business_date between p_day and p_day+1 and lower(btrim(x.raw_json->>'OrderId'))=lower(o.merge_target_order_id)
     and x.payment_status=3 and x.is_canceled=false and x.ref_date>=o.order_date))
   and not (o.quarantined_at is not null and o.quarantine_reason='vanished_unconfirmed'
    and o.closure_receipt_id is null and o.closure_merged_into_order_id is null and o.observed_at<=o.quarantined_at
    and exists(select 1 from pos_open_orders_private.orders s where s.scope=p_scope and s.business_date=p_day
     and lower(s.order_id)=lower(btrim(r.raw_json->>'OrderId')) and lower(s.order_id)<>lower(o.order_id)
     and s.quarantined_at is null and s.closure_merged_into_order_id is null and s.status is distinct from 5
     and (s.table_name is null or lower(btrim(s.table_name))=lower(c.table_name))
     and s.order_date>o.quarantined_at and s.order_date<=r.ref_date))) then return null;end if;
 -- All retained table orders define a generation. A new order permanently invalidates
 -- an older event even after that order is canceled, until a new cleaning action.
 -- A linked merged payment also includes its composite-name orders, its target and its members.
 select coalesce(jsonb_agg(jsonb_build_array(o.order_id,o.order_date,o.status,o.table_name,o.closure_receipt_id,
  o.closure_merged_into_order_id) order by o.order_id),'[]'::jsonb)
  || coalesce((select jsonb_agg(jsonb_build_array('quarantined',q.order_id,q.quarantined_at,q.quarantine_reason,q.observed_at)
    order by q.order_id) from pos_open_orders_private.orders q where q.scope=p_scope and q.business_date=p_day
    and lower(btrim(q.table_name))=lower(c.table_name) and q.quarantined_at is not null),'[]'::jsonb) into epoch
 from pos_open_orders_private.orders o where o.scope=p_scope and o.business_date=p_day and (lower(btrim(o.table_name))=lower(c.table_name)
  or exists(select 1 from unnest(pos_open_orders_private.merge_table_tokens_v1(o.table_name)) t where lower(t)=lower(c.table_name))
  or (linked and (lower(o.order_id)=lower(btrim(r.raw_json->>'OrderId')) or o.closure_receipt_id=r.id)));
 return jsonb_build_object('receiptId',r.id,'orderEpoch',epoch,'evidenceKey',md5(jsonb_build_array(p_table,p_day,
   table_operations_private.receipt_version_v1(r.id),epoch,(select generation from table_operations_private.config where singleton),
   (select coalesce(max(i.id),0) from table_operations_private.invalidations i join table_operations_private.cleaning_events e on e.id=i.event_id
    where e.scope=p_scope and e.table_id=p_table and e.business_date=p_day))::text));
end $$;

-- Display-only entries are needed only for tables without a key: the caller passes the known ones, so
-- a merge that has keys is not proven twice. Otherwise the 20261224161754 body.
drop function table_operations_private.merged_payment_display_v1(text,date);
create function table_operations_private.merged_payment_display_v1(p_scope text,p_day date,p_known jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare result jsonb:='{}'; c record; r public.pos_sales_receipts%rowtype; v_order text; v_branch text:=split_part(p_scope,':',2);
begin
 if not exists(select 1 from pos_open_orders_private.orders o where o.scope=p_scope and o.business_date=p_day
  and o.closure_merged_into_order_id is not null and o.merge_target_order_id is distinct from o.closure_merged_into_order_id) then
  return result;end if;
 -- Only tables such a merge touches: a member's own table or a table its receipt names.
 for c in select k.table_id,k.table_name from table_operations_private.catalog k where k.branch_id=v_branch
   and not (p_known ? k.table_id::text) and exists(select 1 from pos_open_orders_private.orders o left join public.pos_sales_receipts x on x.id=o.closure_receipt_id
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
  if table_operations_private.merge_receipt_conflict_v1(p_scope,p_day,r.id) then continue;end if;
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
revoke all on function table_operations_private.merged_payment_display_v1(text,date,jsonb) from public,anon,authenticated,service_role;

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
      'expiresAt',o.first_verified_at+interval '15 minutes','expired',at_time>=o.first_verified_at+interval '15 minutes'));
    end if;
   end if;
  end loop;
  -- Only tables without a key are looked at again.
  shown:=table_operations_private.merged_payment_display_v1(p_scope,p_day,shown)||shown;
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

create or replace function table_operations_private.invalidate_order_v1() returns trigger language plpgsql security definer set search_path='' as $$
declare fact jsonb; more jsonb;
begin
 if (select enabled from table_operations_private.config where singleton) is distinct from true then return new;end if;
 -- The row as this transaction leaves it, not an intermediate step of the collector's rewrite.
 select jsonb_build_array(o.order_id,o.order_date,o.status,o.table_name,o.closure_receipt_id,o.closure_merged_into_order_id),jsonb_build_array(o.last_table_name,o.merge_target_order_id,o.quarantined_at,o.closure_evidence_hash) into fact,more
  from pos_open_orders_private.orders o where o.scope=new.scope and o.business_date=new.business_date and o.order_id=new.order_id;
 if fact is null then return new;end if;
 if tg_op='UPDATE' and fact is not distinct from jsonb_build_array(old.order_id,old.order_date,old.status,old.table_name,old.closure_receipt_id,old.closure_merged_into_order_id)
  and more is not distinct from jsonb_build_array(old.last_table_name,old.merge_target_order_id,old.quarantined_at,old.closure_evidence_hash) then return new;end if;
 insert into table_operations_private.invalidations(event_id,reason)
 select e.id,'order_generation_changed' from table_operations_private.cleaning_events e
 join table_operations_private.catalog c on c.table_id=e.table_id
 where e.scope=new.scope and e.business_date=new.business_date
  and ((lower(btrim(new.table_name))=lower(c.table_name) or exists(select 1 from jsonb_array_elements(e.order_epoch) v where v->>0=new.order_id))
    and not exists(select 1 from jsonb_array_elements(e.order_epoch) previous_fact where previous_fact=fact)
   -- A merged payment also depends on facts outside its epoch (last table, links, quarantine, proof).
   or case when exists(select 1 from jsonb_array_elements(e.order_epoch) v where jsonb_typeof(v->5)='string'
      and (v->>0=new.order_id or v->>5 in(new.order_id,fact->>5,more->>1,old.closure_merged_into_order_id,old.merge_target_order_id)))
    then table_operations_private.merged_event_void_v1(e.scope,e.business_date,c.table_name,e.receipt_id,e.order_epoch) else false end)
  and not exists(select 1 from table_operations_private.invalidations i where i.event_id=e.id)
 on conflict(event_id) do nothing;
 return new;
end $$;
create or replace function table_operations_private.auto_invalidate_order_v1() returns trigger language plpgsql security definer set search_path='' as $$
declare fact jsonb; more jsonb;
begin
 if (select enabled from table_operations_private.auto_config where singleton) is distinct from true then return new;end if;
 if tg_op='UPDATE' and (old.scope,old.business_date) is distinct from (new.scope,new.business_date) then
  insert into table_operations_private.auto_invalidations(event_id,reason)
  select e.id,'order_scope_changed' from table_operations_private.payment_observations e
   join table_operations_private.catalog c on c.table_id=e.table_id
   where e.scope=old.scope and e.business_date=old.business_date
    and (lower(btrim(old.table_name))=lower(c.table_name) or exists(
      select 1 from jsonb_array_elements(e.order_epoch) v where v->>0=old.order_id))
   on conflict(event_id) do nothing;
 end if;
 -- The row as this transaction leaves it, not an intermediate step of the collector's rewrite.
 select jsonb_build_array(o.order_id,o.order_date,o.status,o.table_name,o.closure_receipt_id,o.closure_merged_into_order_id),jsonb_build_array(o.last_table_name,o.merge_target_order_id,o.quarantined_at,o.closure_evidence_hash) into fact,more
  from pos_open_orders_private.orders o where o.scope=new.scope and o.business_date=new.business_date and o.order_id=new.order_id;
 if fact is null then return new;end if;
 if tg_op='UPDATE' and fact is not distinct from jsonb_build_array(old.order_id,old.order_date,old.status,old.table_name,old.closure_receipt_id,old.closure_merged_into_order_id)
  and more is not distinct from jsonb_build_array(old.last_table_name,old.merge_target_order_id,old.quarantined_at,old.closure_evidence_hash) then return new;end if;
 insert into table_operations_private.auto_invalidations(event_id,reason)
 select e.id,'order_generation_changed' from table_operations_private.payment_observations e
 join table_operations_private.catalog c on c.table_id=e.table_id
 where e.scope=new.scope and e.business_date=new.business_date
  and ((lower(btrim(new.table_name))=lower(c.table_name) or exists(select 1 from jsonb_array_elements(e.order_epoch) v where v->>0=new.order_id))
    and not exists(select 1 from jsonb_array_elements(e.order_epoch) previous_fact where previous_fact=fact)
   -- A merged payment also depends on facts outside its epoch (last table, links, quarantine, proof).
   or case when exists(select 1 from jsonb_array_elements(e.order_epoch) v where jsonb_typeof(v->5)='string'
      and (v->>0=new.order_id or v->>5 in(new.order_id,fact->>5,more->>1,old.closure_merged_into_order_id,old.merge_target_order_id)))
    then table_operations_private.merged_event_void_v1(e.scope,e.business_date,c.table_name,e.receipt_id,e.order_epoch) else false end)
  and not exists(select 1 from table_operations_private.auto_invalidations i where i.event_id=e.id)
 on conflict(event_id) do nothing;
 return new;
end $$;
create or replace function table_operations_private.invalidate_receipt_v1() returns trigger language plpgsql security definer set search_path='' as $$
declare r public.pos_sales_receipts%rowtype;
begin
 if (select enabled from table_operations_private.config where singleton) is distinct from true then
  if tg_op='DELETE' then return old;else return new;end if;
 end if;
 if tg_op='UPDATE' and table_operations_private.receipt_business_v1(to_jsonb(new)) is not distinct from table_operations_private.receipt_business_v1(to_jsonb(old)) then return new;end if;
 if tg_op='DELETE' then r:=old;else r:=new;end if;
 insert into table_operations_private.invalidations(event_id,reason)
 select e.id,'receipt_changed' from table_operations_private.cleaning_events e join table_operations_private.catalog c on c.table_id=e.table_id
 where (r.source='cukcuk' and e.business_date=r.business_date and split_part(e.scope,':',2)=r.branch_id
  and (e.receipt_id=r.id or lower(btrim(r.raw_json->>'TableName'))=lower(c.table_name))
  -- A receipt of any order of a merged payment, whatever table it names (the collector's own rule).
  or case when r.source='cukcuk' and r.business_date in(e.business_date,e.business_date+1)
    and exists(select 1 from jsonb_array_elements(e.order_epoch) v where jsonb_typeof(v->5)='string'
     and (lower(btrim(r.raw_json->>'OrderId')) in(lower(v->>0),lower(v->>5)) or exists(select 1 from pos_open_orders_private.orders m
      where m.scope=e.scope and m.business_date=e.business_date and m.order_id=lower(btrim(r.raw_json->>'OrderId')) and m.closure_receipt_id::text=v->>4)))
   then table_operations_private.merged_event_void_v1(e.scope,e.business_date,c.table_name,e.receipt_id,e.order_epoch) else false end)
  and not exists(select 1 from table_operations_private.invalidations i where i.event_id=e.id)
 on conflict(event_id) do nothing;
 if tg_op='DELETE' then return old;else return new;end if;
end $$;
create or replace function table_operations_private.auto_invalidate_receipt_v1() returns trigger language plpgsql security definer set search_path='' as $$
declare r public.pos_sales_receipts%rowtype; prior_row public.pos_sales_receipts%rowtype;
begin
 if (select enabled from table_operations_private.auto_config where singleton) is distinct from true then
  if tg_op='DELETE' then return old;else return new;end if;
 end if;
 if tg_op='UPDATE' and table_operations_private.receipt_business_v1(to_jsonb(new)) is not distinct from table_operations_private.receipt_business_v1(to_jsonb(old)) then return new;end if;
 if tg_op='DELETE' then r:=old;else r:=new;end if;
 if tg_op='UPDATE' then prior_row:=old;else prior_row:=r;end if;
 insert into table_operations_private.auto_invalidations(event_id,reason)
 select e.id,'receipt_changed' from table_operations_private.payment_observations e join table_operations_private.catalog c on c.table_id=e.table_id
 where (e.receipt_id in(r.id,prior_row.id)
  or (r.source='cukcuk' and e.business_date=r.business_date and split_part(e.scope,':',2)=r.branch_id
   and lower(btrim(r.raw_json->>'TableName'))=lower(c.table_name))
  or (prior_row.source='cukcuk' and e.business_date=prior_row.business_date and split_part(e.scope,':',2)=prior_row.branch_id
   and lower(btrim(prior_row.raw_json->>'TableName'))=lower(c.table_name))
  -- A receipt of any order of a merged payment, whatever table it names (the collector's own rule).
  or case when r.source='cukcuk' and r.business_date in(e.business_date,e.business_date+1)
    and exists(select 1 from jsonb_array_elements(e.order_epoch) v where jsonb_typeof(v->5)='string'
     and (lower(btrim(r.raw_json->>'OrderId')) in(lower(v->>0),lower(v->>5)) or exists(select 1 from pos_open_orders_private.orders m
      where m.scope=e.scope and m.business_date=e.business_date and m.order_id=lower(btrim(r.raw_json->>'OrderId')) and m.closure_receipt_id::text=v->>4)))
   then table_operations_private.merged_event_void_v1(e.scope,e.business_date,c.table_name,e.receipt_id,e.order_epoch) else false end)
  and not exists(select 1 from table_operations_private.auto_invalidations i where i.event_id=e.id)
 on conflict(event_id) do nothing;
 if tg_op='DELETE' then return old;else return new;end if;
end $$;
-- Same names, events and functions; only fired at commit, still inside the collector's transaction.
drop trigger tables_cleaning_order_invalidation on pos_open_orders_private.orders;
create constraint trigger tables_cleaning_order_invalidation after insert or update on pos_open_orders_private.orders
 deferrable initially deferred for each row execute function table_operations_private.invalidate_order_v1();
drop trigger tables_auto_order_invalidation on pos_open_orders_private.orders;
create constraint trigger tables_auto_order_invalidation after insert or update on pos_open_orders_private.orders
 deferrable initially deferred for each row execute function table_operations_private.auto_invalidate_order_v1();

do $$ declare f record; begin
 for f in select * from (values
  ('table_operations_private.auto_context_v1(text,date,uuid)','50c270f5313cf4c94ed10a0d7544b91c',true),
  ('table_operations_private.evidence_v1(text,date,uuid)','ece98bbda4443befb5fdd85f0acf9031',false),
  ('table_operations_private.merged_payment_display_v1(text,date,jsonb)','88fea0108313ec95d476eecce680895b',false),
  ('table_operations_private.merge_receipt_conflict_v1(text,date,bigint)',null,false),
  ('table_operations_private.merged_event_void_v1(text,date,text,bigint,jsonb)',null,false),
  ('table_operations_private.merge_proof_receipt_v1(text,date,bigint,text)',null,false)) v(signature,body_md5,service) loop
  if not exists(select 1 from pg_proc p where p.oid=to_regprocedure(f.signature)
    and (f.body_md5 is null or md5(replace(p.prosrc,E'\r\n',E'\n'))=f.body_md5) and p.prosecdef=f.service and p.provolatile='s'
    and p.proconfig @> array['search_path=""']
    and has_function_privilege('service_role',p.oid,'EXECUTE')=f.service
    and not has_function_privilege('anon',p.oid,'EXECUTE')
    and not has_function_privilege('authenticated',p.oid,'EXECUTE')) then
   raise exception 'tables_merge_proof_postcheck_failed: %',f.signature;end if;
 end loop;
 if (select count(*) from pg_trigger t join pg_proc p on p.oid=t.tgfoid
   where t.tgrelid='pos_open_orders_private.orders'::regclass and t.tgenabled='O' and t.tgdeferrable and t.tginitdeferred and p.prosecdef
   and p.proconfig @> array['search_path=""'] and md5(replace(p.prosrc,E'\r\n',E'\n'))=any(array['885940e4615801b6387b6cd3b8ad7337','0d257e833f237b8492873e32553b984a'])
   and t.tgname in('tables_cleaning_order_invalidation','tables_auto_order_invalidation'))<>2 then
  raise exception 'tables_merge_proof_hook_postcheck_failed';end if;
 if (select count(*) from pg_trigger t join pg_proc p on p.oid=t.tgfoid
   where t.tgrelid='public.pos_sales_receipts'::regclass and t.tgenabled='O' and not t.tgdeferrable and p.prosecdef
   and p.proconfig @> array['search_path=""'] and md5(replace(p.prosrc,E'\r\n',E'\n'))=any(array['ea2f10c0f71751808cdf3dd22d8be95f','f5c12133e31d59e06b4cf2dfc7649d6b'])
   and t.tgname in('tables_cleaning_receipt_invalidation','tables_auto_receipt_invalidation'))<>2 then
  raise exception 'tables_merge_proof_hook_postcheck_failed';end if;
end $$;
commit;
