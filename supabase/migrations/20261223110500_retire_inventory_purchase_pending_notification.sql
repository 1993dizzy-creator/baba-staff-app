-- BABA-NOTIFICATION-10A (1/2). Follows 20261222083500 (applied, unchanged).
--
-- A. ledger.inventory_purchase_pending is retired like sales.pos_unpaid_long: no longer listed,
--    configurable, discovered, created or pushed. Type, policy, audit and past notifications stay.
--    The ledger candidates, their confirmation, the work banner and automatic posting are not touched:
--    notification_private.inventory_projection_work keeps answering 'pending' for them.
-- B. ledger.inventory_purchase_review keeps its rule, policy, recipients and OFF state. It is now decided on
--    its own (it was decided together with the pending type, whose code was also the key of the shared
--    check row and of discovery), and its text says what it is: a purchase whose source record and
--    ledger do not match.
-- C. Callers of an older app still name the pending type next to others in one request (receiving also
--    synchronizes low stock and supplier payments). It is left out of the request; the rest runs as before.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- A. Retire the type ------------------------------------------------------------------------------------
update notification_private.types set retired_at = now()
  where code = 'ledger.inventory_purchase_pending' and retired_at is null;
-- None expected (the policy was never ON). 'type_retired' is not a completion of the work.
update notification_private.notifications set status = 'resolved', resolved_at = now(), resolution_reason = 'type_retired'
  where type_code = 'ledger.inventory_purchase_pending' and status = 'open';
update notification_private.work_subjects set active = false, cleared_at = now()
  where type_code = 'ledger.inventory_purchase_pending' and active;
update notification_private.policies set enabled = false, push_enabled = false, revision = revision + 1, updated_at = now()
  where type_code = 'ledger.inventory_purchase_pending' and (enabled or push_enabled);
alter table notification_private.policies add constraint inventory_purchase_pending_retired
  check (type_code <> 'ledger.inventory_purchase_pending' or (not enabled and not push_enabled));
delete from notification_private.type_push_areas where type_code = 'ledger.inventory_purchase_pending';

create or replace function notification_private.is_work_type(p_type text) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select coalesce(p_type in ('attendance.early_leave_review','attendance.missing_checkout',
    'ledger.inventory_purchase_review','inventory.low_stock','partner.supplier_payment_unconfirmed'),false)
$$;

-- B. A purchase root is checked under the review type. Existing check rows and undecided transitions keep
-- their state (retry counts, times) under the new key.
create or replace function notification_private.work_check_key(p_type text) returns text
language sql immutable set search_path = pg_catalog as $$
  select case when p_type like 'ledger.inventory_purchase_%' then 'ledger.inventory_purchase_review' else p_type end
$$;
update notification_private.work_checks set type_code = 'ledger.inventory_purchase_review'
  where type_code = 'ledger.inventory_purchase_pending';
update notification_private.work_marks set type_code = 'ledger.inventory_purchase_review'
  where type_code = 'ledger.inventory_purchase_pending';

-- Keep the applied common functions and their grants; change them at one anchor each.
-- Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    -- Never pushed, also when a delivery is already waiting or claimed.
    ('notification_private.work_push_current(text,text,text,timestamptz)',
      $old$if p_type = 'sales.pos_unpaid_long' then return false; end if;$old$,
      $new$if p_type in ('sales.pos_unpaid_long','ledger.inventory_purchase_pending') then return false; end if;$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)',
      $old$when g.type_code='sales.pos_unpaid_long' then 'not_allowed'$old$,
      $new$when g.type_code in ('sales.pos_unpaid_long','ledger.inventory_purchase_pending') then 'not_allowed'$new$),
    -- Review text: what does not match is named on the first line.
    ('notification_private.work_eval(text,bigint)',
      $old$else '입고 검토 필요' end$old$, $new$else '입고 장부 검토 필요' end$new$),
    ('notification_private.work_eval(text,bigint)',
      $old$else 'Phiếu nhập cần kiểm tra' end$old$, $new$else 'Cần kiểm tra sổ nhập kho' end$new$),
    ('notification_private.work_eval(text,bigint)',
      $old$else E'\n장부내역에서 입고 내용을 검토해 주세요.' end$old$,
      $new$else E' · 입고 원본 불일치\n장부내역에서 입고 내용을 검토해 주세요.' end$new$),
    ('notification_private.work_eval(text,bigint)',
      $old$else E'\nVui lòng kiểm tra nội dung phiếu nhập trong sổ.' end$old$,
      $new$else E' · Phiếu nhập gốc không khớp\nVui lòng kiểm tra nội dung phiếu nhập trong sổ.' end$new$),
    -- The review type alone; same advisory lock name as before.
    ('public.notification_work_sync_v1(text,bigint)',
      $old$then array['ledger.inventory_purchase_pending','ledger.inventory_purchase_review'] else$old$,
      $new$then array['ledger.inventory_purchase_review'] else$new$),
    -- Discovery: the same source rows (also waiting candidates: an edited purchase can turn into a review).
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$  if p_types is not null and (cardinality(p_types) = 0$old$,
      $new$  p_types := array_remove(p_types,'ledger.inventory_purchase_pending');
  if p_types is not null and (cardinality(p_types) = 0$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$'ledger.inventory_purchase_pending','ledger.inventory_purchase_review','inventory.low_stock'$old$,
      $new$'ledger.inventory_purchase_review','inventory.low_stock'$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$select 'ledger.inventory_purchase_pending'::text,k.root$old$,
      $new$select 'ledger.inventory_purchase_review'::text,k.root$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$c.type_code = 'ledger.inventory_purchase_pending'$old$,
      $new$c.type_code = 'ledger.inventory_purchase_review'$new$),
    ('public.notification_work_release_v1(text[],uuid)',
      $old$  if p_types is null or cardinality(p_types) = 0$old$,
      $new$  p_types := array_remove(p_types,'ledger.inventory_purchase_pending');
  if p_types is null or cardinality(p_types) = 0$new$),
    ('public.notification_work_sync_targets_v1(text,bigint[])',
      $old$select 'ledger.inventory_purchase_pending'::text type_code$old$,
      $new$select 'ledger.inventory_purchase_review'::text type_code$new$),
    ('public.notification_work_sync_targets_v1(text,bigint[])',
      $old$select 'ledger.inventory_purchase_pending',coalesce$old$,
      $new$select 'ledger.inventory_purchase_review',coalesce$new$)
  ) p(signature,anchor,replacement) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,'')) <> length(change.anchor) then
      raise exception 'Unexpected notification baseline: % (%)',change.signature,left(change.anchor,60);
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

commit;
