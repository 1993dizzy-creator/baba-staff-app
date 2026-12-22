-- BABA-NOTIFICATION-09-EXPANSION-REFINE. Follows 20261221150929 (applied, unchanged).
--
-- A. sales.pos_unpaid_long is retired: no longer listed, configurable, discovered, created or pushed.
--    Its type, policy, audit and past notifications stay (retired_at marks it; nothing is deleted).
-- B. The two partner types become push-capable (PARTNER area). Push stays OFF until an admin turns it on.
--    Supplier registration keeps its own occurrence proof; a push also needs the push channel to have been
--    ON when the work occurred and ever since, so switching it on never sends earlier work.
-- C. partner.supplier_payment_unconfirmed: one notification per supplier (ledger party) instead of one per
--    payable, and only for purchases still unconfirmed 24 hours after they were received.
--    * Received = inventory_logs.created_at of the original purchase (never a payable, correction or
--      metadata time), so a correction or re-booking does not restart the 24 hours.
--    * Prepaid = the confirmed booking itself (source_snapshot.paymentVerification = 'pending'). The
--      supplier's current payment terms are not consulted. Postpaid and unspecified purchases never carry it.
--    * supplier_payment_items records, once per (supplier, purchase), whether that purchase belongs to an
--      occurrence (generation) or is excluded (generation null: it became due before this install, while the
--      policy was OFF, or before its last change). Excluded purchases are never sent or counted, and
--      never hide a later one of the same supplier.
--    * Further purchases of a supplier with a current occurrence join it silently; it is resolved when all
--      its purchases are settled; a purchase that becomes due afterwards starts a new occurrence.
--      "Afterwards" compares recorded times (payment allocation, purchase reversal), never the time of the
--      sweep; when they do not prove a gap, the current occurrence simply continues without a new push.
-- No business row, amount, status or posting is changed. No scan of existing work at install.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- A. Retire the type ------------------------------------------------------------------------------------
alter table notification_private.types add column retired_at timestamptz;
update notification_private.types set retired_at = now() where code = 'sales.pos_unpaid_long';
-- Work of the retired type still shown as open (none expected: the policy was never ON) ends here.
update notification_private.notifications set status = 'resolved', resolved_at = now(), resolution_reason = 'type_retired'
  where type_code = 'sales.pos_unpaid_long' and status = 'open';
update notification_private.work_subjects set active = false, cleared_at = now()
  where type_code = 'sales.pos_unpaid_long' and active;
update notification_private.policies set enabled = false, push_enabled = false, revision = revision + 1, updated_at = now()
  where type_code = 'sales.pos_unpaid_long' and (enabled or push_enabled);
alter table notification_private.policies add constraint pos_unpaid_long_retired
  check (type_code <> 'sales.pos_unpaid_long' or (not enabled and not push_enabled));
delete from notification_private.type_push_areas where type_code = 'sales.pos_unpaid_long';

create or replace function notification_private.is_work_type(p_type text) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select coalesce(p_type in ('attendance.early_leave_review','attendance.missing_checkout',
    'ledger.inventory_purchase_pending','ledger.inventory_purchase_review','inventory.low_stock',
    'partner.supplier_payment_unconfirmed'),false)
$$;

-- B. Partner push ---------------------------------------------------------------------------------------
alter table notification_private.policies
  drop constraint supplier_alias_work_no_push,
  drop constraint supplier_payment_work_no_push;
insert into notification_private.type_push_areas(type_code,area_code,requires_occurred_at) values
  ('partner.supplier_registration_pending','PARTNER',true),
  ('partner.supplier_payment_unconfirmed','PARTNER',true);

-- Channel state when the work occurred. Contexts stored before this migration have no channel keys: they
-- were in-app only (eligible = in-app ON) and are never pushed.
create or replace function notification_private.supplier_alias_policy_context() returns jsonb
language sql stable set search_path=pg_catalog,public as $$
  select jsonb_build_object('revision',p.revision,'eligible',p.enabled and (p.in_app_enabled or p.push_enabled),
    'inApp',p.in_app_enabled,'push',p.push_enabled,
    'recipients',case when p.enabled and (p.in_app_enabled or p.push_enabled) then coalesce((
      select jsonb_object_agg(a.id::text,true) from public.users u
      cross join lateral notification_private.actor(u.id) a
      where lower(btrim(u.role::text)) in ('owner','master')
        and notification_private.can_see(array['owner','master'],true,true,p.rules,a.id,a.role,a.part)
    ),'{}'::jsonb) else '{}'::jsonb end)
  from notification_private.policies p where p.type_code='partner.supplier_registration_pending'
$$;

-- The type and the given channel were ON at the occurrence and have stayed ON since.
create function notification_private.supplier_alias_channel_steady(ctx jsonb,p_push boolean) returns boolean
language sql stable set search_path=pg_catalog as $$
  select coalesce(ctx->>'eligible'='true' and p.enabled
    and case when p_push then ctx->>'push'='true' and p.push_enabled
      else coalesce(ctx->>'inApp',ctx->>'eligible')='true' and p.in_app_enabled end
    and (ctx->>'revision')::integer <= p.revision
    and not exists(select 1 from notification_private.policy_audit a
      where a.type_code=p.type_code and a.revision>(ctx->>'revision')::integer
        and (a.after_policy->>'enabled' is distinct from 'true'
          or a.after_policy->>(case when p_push then 'pushEnabled' else 'inAppEnabled' end) is distinct from 'true')),false)
  from notification_private.policies p where p.type_code='partner.supplier_registration_pending'
$$;
create or replace function notification_private.supplier_alias_policy_steady(ctx jsonb) returns boolean
language sql stable set search_path=pg_catalog as $$
  select notification_private.supplier_alias_channel_steady(ctx,false)
    or notification_private.supplier_alias_channel_steady(ctx,true)
$$;

-- The receipt evidence of supplier_alias_current_receipt, read without locks (push checks are read only).
-- Unclear evidence counts as none.
create function notification_private.supplier_alias_receipt_valid(
  p_alias bigint,p_generation bigint,p_first_log bigint,p_name text
) returns boolean language sql stable set search_path=pg_catalog,public as $$
  select coalesce(notification_private.supplier_alias_receipt_evidence(p_first_log,p_name,false,false),false)
    or exists(select 1 from (
      (select log_id,occurred_at from notification_private.supplier_alias_use_proof
        where alias_id=p_alias and generation=p_generation and log_id<>p_first_log
        order by occurred_at desc,log_id desc limit 7)
      union all
      select log_id,occurred_at from notification_private.supplier_alias_capture
        where alias_id=p_alias and generation=p_generation and log_id<>p_first_log
      order by occurred_at desc,log_id desc limit 7
    ) p where notification_private.supplier_alias_receipt_evidence(p.log_id,p_name,false,false))
$$;

-- Push only while this very generation is the pending one, recent, with push ON since it occurred and its
-- receipt still valid (a reopened candidate has no receipt: its audited action is the occurrence).
create function notification_private.supplier_alias_push_current(p_key text,p_subject text,p_at timestamptz) returns boolean
language sql stable set search_path=pg_catalog,public as $$
  select coalesce(p_at > now() - interval '1 hour',false) and exists(
    select 1 from notification_private.supplier_alias_work s
    join public.business_partner_supplier_aliases a on a.id=s.alias_id
    where s.alias_id=case when p_subject ~ '^[1-9][0-9]{0,15}$' then p_subject::bigint end
      and s.active and s.occurred_at=p_at and p_key=notification_private.supplier_alias_key(s.alias_id,s.generation)
      and a.status='pending' and a.business_partner_id is null
      and (notification_private.supplier_alias_latest_audit(s.alias_id)).id=s.generation
      and not exists(select 1 from notification_private.supplier_alias_capture c
        where c.alias_id=s.alias_id and c.generation=s.generation and c.unknown)
      and notification_private.supplier_alias_channel_steady(s.context,true)
      and (s.log_id is null or notification_private.supplier_alias_receipt_valid(s.alias_id,s.generation,
        s.log_id,a.normalized_name)))
$$;

-- C. Supplier payment groups ----------------------------------------------------------------------------
-- Purchases that became due before this moment are existing work: excluded, never sent.
alter table notification_private.work_runtime add column supplier_payment_from timestamptz not null default now();

create table notification_private.supplier_payment_items (
  inventory_log_id bigint not null check (inventory_log_id > 0),
  party_id bigint not null check (party_id > 0),
  -- The occurrence (work_subjects.generation of this supplier) it belongs to; null = excluded.
  generation integer check (generation >= 1),
  fact_at timestamptz not null,
  decided_at timestamptz not null default now(),
  primary key (inventory_log_id,party_id)
);
create index supplier_payment_items_party_idx on notification_private.supplier_payment_items(party_id,generation);
alter table notification_private.supplier_payment_items enable row level security;

-- Subjects of this type were payable ids and are supplier (ledger party) ids from here on. Occurrences
-- recorded under the old rule (none expected: the policy was never ON) are resolved, history kept.
do $$
declare r record;
begin
  for r in select subject_id from notification_private.work_subjects
      where type_code = 'partner.supplier_payment_unconfirmed' and active order by subject_id loop
    perform notification_private.work_close('partner.supplier_payment_unconfirmed',r.subject_id,now());
  end loop;
end $$;
delete from notification_private.work_marks where type_code = 'partner.supplier_payment_unconfirmed';
delete from notification_private.work_checks where type_code = 'partner.supplier_payment_unconfirmed';

-- Confirmed prepaid purchases still waiting for payment confirmation, with an unambiguous purchase and
-- supplier. Anything that does not match (another party on the booking, a supplier that is not the one
-- linked to that party, no original purchase log) is left out rather than guessed.
create view notification_private.supplier_payment_pending as
  select p.id payable_id,p.party_id,p.original_amount,p.created_at booked_at,e.id transaction_id,
    l.id inventory_log_id,l.created_at received_at
  from public.ledger_payables p
  join public.ledger_transactions e on e.id = p.expense_transaction_id
  join public.business_partner_ledger_parties m on m.ledger_party_id = p.party_id
  join public.inventory_logs l on l.id = case when e.source_snapshot->>'inventory_log_id' ~ '^[1-9][0-9]{0,15}$'
    then (e.source_snapshot->>'inventory_log_id')::bigint end
  where p.status in ('unpaid','partially_paid') and e.status = 'confirmed'
    and e.source_snapshot->>'paymentVerification' = 'pending'
    and e.source_type in ('inventory_purchase_candidate','inventory_purchase_log','inventory_purchase_rebook')
    and e.party_id = p.party_id
    and (e.source_snapshot->>'purchase_supplier_partner_id' is null
      or e.source_snapshot->>'purchase_supplier_partner_id' = m.business_partner_id::text)
    and l.reason = 'purchase' and l.correction_of_inventory_log_id is null;

-- Since when the purchase has been waiting for payment confirmation, through its re-bookings: overall
-- (pending_at) and under its current supplier (party_at, later only after a supplier correction).
create function notification_private.supplier_payment_since(p_transaction bigint)
returns table(pending_at timestamptz,party_at timestamptz)
language sql stable set search_path = pg_catalog, public as $$
  with recursive chain as (
    select e.correction_of_id prior,p.party_id,p.created_at booked_at,true same_party,1 depth
    from public.ledger_transactions e join public.ledger_payables p on p.expense_transaction_id = e.id
    where e.id = p_transaction
    union all
    select t.correction_of_id,c.party_id,p.created_at,c.same_party and p.party_id = c.party_id,c.depth + 1
    from chain c
    join public.ledger_transactions t on t.id = c.prior and t.source_snapshot->>'paymentVerification' = 'pending'
      and t.source_type in ('inventory_purchase_candidate','inventory_purchase_log','inventory_purchase_rebook')
    join public.ledger_payables p on p.expense_transaction_id = t.id
    where c.depth < 100
  )
  select min(booked_at),min(booked_at) filter (where same_party) from chain
$$;

-- One supplier's purchases that are due now: 24 hours after receipt and still with an amount left.
-- first_at decides eligibility (policy, install); fact_at is when it became this supplier's work.
create function notification_private.supplier_payment_due(p_party bigint)
returns table(inventory_log_id bigint,first_at timestamptz,fact_at timestamptz,booked_at timestamptz,remaining numeric)
language sql stable set search_path = pg_catalog, public as $$
  select w.inventory_log_id,greatest(w.received_at + interval '24 hours',b.pending_at),
    greatest(w.received_at + interval '24 hours',b.party_at),w.booked_at,r.remaining
  from notification_private.supplier_payment_pending w
  cross join lateral notification_private.supplier_payment_since(w.transaction_id) b
  cross join lateral (select w.original_amount - coalesce((select sum(a.allocated_amount)
    from public.ledger_payable_allocations a
    join public.ledger_transactions pt on pt.id = a.payment_transaction_id and pt.status = 'confirmed'
    where a.payable_id = w.payable_id),0) remaining) r
  where w.party_id = p_party and w.received_at <= now() - interval '24 hours' and r.remaining > 0
$$;

-- What is still open of one occurrence.
create function notification_private.supplier_payment_open(p_party bigint,p_generation integer)
returns table(items integer,total numeric,fact_at timestamptz)
language sql stable set search_path = pg_catalog, public as $$
  select count(*)::integer,sum(d.remaining),min(i.fact_at)
  from notification_private.supplier_payment_due(p_party) d
  join notification_private.supplier_payment_items i
    on i.inventory_log_id = d.inventory_log_id and i.party_id = p_party and i.generation = p_generation
$$;

-- When a booking recorded as payment-pending ended: the last payment allocation of a fully paid one or the
-- reversal of a cancelled one. 'infinity' while it is open or when the records do not prove an end.
create function notification_private.supplier_payment_ended(p_payable bigint) returns timestamptz
language sql stable set search_path = pg_catalog, public as $$
  select coalesce((select case p.status
    when 'paid' then (select max(a.created_at) from public.ledger_payable_allocations a
      join public.ledger_transactions t on t.id = a.payment_transaction_id and t.status = 'confirmed'
      where a.payable_id = p.id having sum(a.allocated_amount) >= p.original_amount)
    when 'cancelled' then (select min(t.created_at) from public.ledger_transactions t
      where t.correction_of_id = p.expense_transaction_id and t.source_type = 'inventory_purchase_reversal'
        and t.status = 'confirmed')
    end from public.ledger_payables p where p.id = p_payable),'infinity'::timestamptz)
$$;

-- Did the supplier's work go on without a gap from its current occurrence until p_at (when the next
-- purchase became due)? Followed from the recorded end of the occurrence through purchases that became due
-- since p_since but were settled before any sweep saw them: each must have started before the work so far
-- ended. One that started after a gap belongs to later work, even if it overlaps the next purchase.
-- An unproven end counts as still open; only a proven gap returns false.
create function notification_private.supplier_payment_continuous(
  p_party bigint,p_generation integer,p_at timestamptz,p_since timestamptz
) returns boolean language sql stable set search_path = pg_catalog, public as $$
  with bookings as materialized (
    -- The latest booking of each purchase.
    select distinct on (x.log_id) x.* from (
      select p.id,p.status,p.updated_at,e.id transaction_id,(e.source_snapshot->>'inventory_log_id')::bigint log_id,
        count(*) over (partition by e.source_snapshot->>'inventory_log_id') bookings
      from public.ledger_payables p join public.ledger_transactions e on e.id = p.expense_transaction_id
      where p.party_id = p_party and e.source_snapshot->>'paymentVerification' = 'pending'
        and e.source_type in ('inventory_purchase_candidate','inventory_purchase_log','inventory_purchase_rebook')
        and e.source_snapshot->>'inventory_log_id' ~ '^[1-9][0-9]{0,15}$'
    ) x order by x.log_id,x.id desc
  ), own as materialized (
    select coalesce(max(notification_private.supplier_payment_ended(b.id)),'infinity') ended_at
    from notification_private.supplier_payment_items i left join bookings b on b.log_id = i.inventory_log_id
    where i.party_id = p_party and i.generation = p_generation
  ), unseen as materialized (
    select f.started_at,z.ended_at
    from own o join bookings b on b.updated_at >= o.ended_at and (b.status in ('paid','cancelled') or b.bookings > 1)
    join public.inventory_logs l on l.id = b.log_id and l.reason = 'purchase' and l.correction_of_inventory_log_id is null
    cross join lateral notification_private.supplier_payment_since(b.transaction_id) w
    cross join lateral (select greatest(l.created_at + interval '24 hours',w.pending_at) first_at,
      greatest(l.created_at + interval '24 hours',w.party_at) started_at) f
    cross join lateral (select notification_private.supplier_payment_ended(b.id) ended_at) z
    where f.first_at >= p_since and f.started_at <= p_at and z.ended_at > f.started_at
      and not exists (select 1 from notification_private.supplier_payment_items x
        where x.inventory_log_id = b.log_id and x.party_id = p_party)
  )
  -- A gap: some recorded end before p_at, not before the occurrence's own, at which nothing else was open.
  select not exists (
    select 1 from (select ended_at from own union all select u.ended_at from unseen u join own o on u.ended_at > o.ended_at) x
    where x.ended_at < p_at
      and not exists (select 1 from unseen u where u.started_at <= x.ended_at and u.ended_at > x.ended_at))
$$;

-- One supplier's decision (the counterpart of work_sync_one). The caller holds the subject's advisory
-- lock; everything is decided in one subtransaction or not at all.
create function notification_private.supplier_payment_sync_one(p_party bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  c_type constant text := 'partner.supplier_payment_unconfirmed';
  s notification_private.work_subjects;
  g record;
  v_policy record;
  v_ids bigint[];
  v_generation integer;
  v_name text;
  v_from timestamptz;
  v_next timestamptz;
  v_previous jsonb;
  v_result jsonb;
begin
  select * into s from notification_private.work_subjects
    where type_code = c_type and subject_id = p_party for update nowait;
  select array_agg(m.id) into v_ids from notification_private.work_marks m
    where m.type_code = c_type and m.subject_id = p_party;
  begin
    -- Each newly due purchase is decided once: only if the type was already ON, with no later policy
    -- change, when it became due. The policy row is shared until this decision commits.
    select enabled,revision,updated_at into v_policy from notification_private.policies
      where type_code = c_type for share nowait;
    select supplier_payment_from into v_from from notification_private.work_runtime where id = 1;

    -- All purchases of the current occurrence are settled: it ends, unless the next eligible purchase was
    -- already due before that (or this cannot be told). Then the work never stopped: that purchase joins it.
    if coalesce(s.active,false) then
      select * into g from notification_private.supplier_payment_open(p_party,s.generation);
      if g.items = 0 then
        select min(d.fact_at) into v_next from notification_private.supplier_payment_due(p_party) d
          left join notification_private.supplier_payment_items x
            on x.inventory_log_id = d.inventory_log_id and x.party_id = p_party
          where v_policy.enabled and v_policy.updated_at <= d.first_at and d.first_at >= v_from
            and (x.inventory_log_id is null or (x.decided_at < d.booked_at and d.fact_at > x.fact_at));
        if v_next is null or not notification_private.supplier_payment_continuous(
            p_party,s.generation,v_next,greatest(v_policy.updated_at,v_from)) then
          v_previous := notification_private.work_close(c_type,p_party,now());
          s.active := false;
        end if;
      end if;
    end if;
    v_generation := coalesce(s.generation,0) + case when coalesce(s.active,false) then 0 else 1 end;

    -- A later booking is looked at once more: it starts anew only when the purchase came back to this
    -- supplier after having been corrected to another one (a later fact time), never on a plain re-booking.
    insert into notification_private.supplier_payment_items as i(inventory_log_id,party_id,generation,fact_at)
      select d.inventory_log_id,p_party,
        case when v_policy.enabled and v_policy.updated_at <= d.first_at and d.first_at >= v_from then v_generation end,
        d.fact_at
      from notification_private.supplier_payment_due(p_party) d
      where not exists (select 1 from notification_private.supplier_payment_items x
        where x.inventory_log_id = d.inventory_log_id and x.party_id = p_party and x.decided_at >= d.booked_at)
      on conflict (inventory_log_id,party_id) do update set decided_at = now(),
        generation = case when excluded.fact_at > i.fact_at and i.generation is distinct from v_generation
          then excluded.generation else i.generation end,
        fact_at = case when excluded.fact_at > i.fact_at and i.generation is distinct from v_generation
          then excluded.fact_at else i.fact_at end;

    if coalesce(s.active,false) then
      v_result := jsonb_build_object('status','observed','id',s.notification_id);
    else
      select * into g from notification_private.supplier_payment_open(p_party,v_generation);
      if g.items = 0 then
        v_result := coalesce(v_previous,jsonb_build_object('status','obsolete'));
        v_previous := null;
      else
        perform 1 from notification_private.push_scopes where code in ('ALL','PARTNER') order by code for share nowait;
        -- Recorded before the upsert: the push enqueue trigger (same statement) checks this row.
        insert into notification_private.work_subjects as x(type_code,subject_id,generation,active,occurred_at,state,policy_revision)
        values (c_type,p_party,v_generation,true,g.fact_at,'created',v_policy.revision)
        on conflict (type_code,subject_id) do update set generation = excluded.generation, active = true,
          occurred_at = excluded.occurred_at, state = 'created', policy_revision = excluded.policy_revision,
          notification_id = null, recorded_at = now();
        select notification_private.work_text(name,'-') into v_name from public.ledger_parties where id = p_party;
        v_result := public.notification_upsert_v2(c_type,notification_private.work_key(p_party,v_generation),
          jsonb_build_object('titleKo','거래처 결제 확인 필요','titleVi','Cần xác nhận thanh toán NCC',
            'bodyKo',coalesce(v_name,'-') || ' · 알림 시 ' || g.items || '건 · 잔액 ' || notification_private.work_number(g.total)
              || '₫' || E'\n미납금 현황의 기타에서 결제를 확인해 주세요.',
            'bodyVi',coalesce(v_name,'-') || ' · Lúc báo ' || g.items || ' phiếu · nợ ' || notification_private.work_number(g.total)
              || '₫' || E'\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.',
            'subjectType','ledger_party','subjectId',p_party::text,
            -- No month: the screen opens on the current month, the only one that lists every purchase still
            -- unconfirmed (also those that join later) and accepts the payment.
            'href','/admin/ledger/payables'),
          g.fact_at);
        if coalesce(v_result->>'status','') not in ('created','observed') then
          raise exception using errcode = 'BW901', message = coalesce(v_result->>'status','unknown');
        end if;
        update notification_private.work_subjects set notification_id = (v_result->>'id')::bigint
          where type_code = c_type and subject_id = p_party;
      end if;
    end if;
    delete from notification_private.work_marks where id = any(coalesce(v_ids,'{}'));
  exception when sqlstate 'BW901' or lock_not_available then
    return jsonb_build_object('status','retry','type',c_type,'reason',sqlerrm);
  end;
  return v_result || jsonb_build_object('type',c_type)
    || case when v_previous is not null then jsonb_build_object('previous',v_previous) else '{}'::jsonb end;
end $$;

create or replace function notification_private.work_push_current(p_type text,p_key text,p_subject text,p_at timestamptz)
returns boolean language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  if p_type = 'sales.pos_unpaid_long' then return false; end if;
  if p_type = 'partner.supplier_registration_pending' then
    return notification_private.supplier_alias_push_current(p_key,p_subject,p_at);
  end if;
  if not notification_private.is_work_type(p_type) then return true; end if;
  if p_at is null or p_at <= now() - interval '1 hour' or p_subject is null or p_subject !~ '^[1-9][0-9]{0,15}$' then
    return false;
  end if;
  if not exists (select 1 from notification_private.work_subjects s
      join notification_private.policies p on p.type_code = s.type_code and p.revision = s.policy_revision
      where s.type_code = p_type and s.subject_id = p_subject::bigint and s.active and s.state = 'created'
        and s.occurred_at = p_at and p_key = notification_private.work_key(s.subject_id,s.generation)) then
    return false;
  end if;
  -- A recorded clear transition not yet consumed also stops it.
  if exists (select 1 from notification_private.work_marks m where m.type_code = p_type
      and m.subject_id = p_subject::bigint and m.edge = 'clear' and m.marked_at > p_at) then
    return false;
  end if;
  return coalesce((select e.state = 'open' from notification_private.work_eval(p_type,p_subject::bigint) e),false);
end $$;

-- Supplier payment state of work_eval: the current occurrence still has an open purchase. The rest of the
-- applied function (the other types) is kept as it is.
do $patch$
declare definition text; v_at integer;
  c_anchor constant text := E'  -- partner.supplier_payment_unconfirmed\n  select p.id,p.status,p.original_amount';
begin
  definition := replace(pg_get_functiondef('notification_private.work_eval(text,bigint)'::regprocedure),chr(13),'');
  v_at := strpos(definition,c_anchor);
  if v_at = 0 or length(definition)-length(replace(definition,c_anchor,'')) <> length(c_anchor)
      or right(rtrim(definition,E'\n '),length('end $function$')) <> 'end $function$' then
    raise exception 'Unexpected work notification baseline: work_eval';
  end if;
  execute left(definition,v_at - 1) || $new$  -- partner.supplier_payment_unconfirmed: subject = supplier (ledger party).
  select case when o.items > 0 then 'open' else 'clear' end,o.fact_at into state,occurred_at
    from (select coalesce((select s.generation from notification_private.work_subjects s
      where s.type_code = p_type and s.subject_id = p_subject and s.active),0) generation) c
    cross join lateral notification_private.supplier_payment_open(p_subject,c.generation) o;
  return next;
end $function$$new$;
end
$patch$;

-- Keep the applied common functions and their grants; change them at one anchor each.
-- Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    -- A. Settings and writer contracts leave retired types out.
    ('public.notification_policy_list_v1(bigint)',
      $old$from notification_private.types t join notification_private.policies p on p.type_code = t.code)$old$,
      $new$from notification_private.types t join notification_private.policies p on p.type_code = t.code
      where t.retired_at is null)$new$),
    ('public.notification_push_scope_list_v1(bigint)',
      $old$left join notification_private.type_push_areas ta on ta.type_code = t.code)$old$,
      $new$left join notification_private.type_push_areas ta on ta.type_code = t.code
      where t.retired_at is null)$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$  if not found then return jsonb_build_object('status', 'unknown_type'); end if;$old$,
      $new$  if not found then return jsonb_build_object('status', 'unknown_type'); end if;
  if v_type.retired_at is not null then return jsonb_build_object('status', 'disabled'); end if;$new$),
    -- A + B. Policy save: retired types do not exist for it; the partner types accept push.
    ('public.notification_policy_update_v1(bigint,text,integer,jsonb)',
      $old$  if p_type_code='partner.supplier_registration_pending' and p_policy->>'pushEnabled'='true' then
    return jsonb_build_object('status','invalid_input');
  end if;
$old$,
      $new$  if exists (select 1 from notification_private.types where code = p_type_code and retired_at is not null) then
    return jsonb_build_object('status','not_found');
  end if;
$new$),
    ('public.notification_policy_update_v1(bigint,text,integer,jsonb)',
      $old$  if p_type_code='partner.supplier_payment_unconfirmed' and p_policy->>'pushEnabled'='true' then
    return jsonb_build_object('status','invalid_input');
  end if;
$old$, ''),
    -- B. Queue, claim, pre-send and device settings.
    ('notification_private.enqueue_push_deliveries()',
      $old$n.type_code<>'partner.supplier_registration_pending' and $old$, ''),
    ('notification_private.enqueue_push_deliveries()',
      $old$and n.type_code <> 'partner.supplier_payment_unconfirmed'
    $old$, ''),
    ('public.notification_push_claim_v1(bigint,integer,integer)',
      $old$when g.type_code='partner.supplier_registration_pending' then 'not_allowed'$old$,
      $new$when g.type_code='sales.pos_unpaid_long' then 'not_allowed'$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)',
      $old$when g.type_code='partner.supplier_payment_unconfirmed' then 'not_allowed'
      when notification_private.is_work_type(g.type_code) and not exists ($old$,
      $new$when (notification_private.is_work_type(g.type_code) or g.type_code='partner.supplier_registration_pending') and not exists ($new$),
    ('public.notification_push_device_preference_ready_v1(bigint,uuid)',
      $old$'inventory.low_stock', 'sales.pos_unpaid_long' then$old$,
      $new$'inventory.low_stock',
      'partner.supplier_registration_pending', 'partner.supplier_payment_unconfirmed' then$new$),
    ('public.notification_push_device_preference_ready_v1(bigint,uuid)',
      $old$when 'partner.supplier_payment_unconfirmed' then return$old$,
      $new$when 'sales.pos_unpaid_long' then return$new$),
    ('public.notification_work_push_ready_v1(bigint,uuid)',
      $old$and notification_private.is_work_type(n.type_code) and n.type_code <> 'partner.supplier_payment_unconfirmed'$old$,
      $new$and (notification_private.is_work_type(n.type_code) or n.type_code = 'partner.supplier_registration_pending')$new$),
    ('public.notification_push_device_preferences_v1(bigint,bigint,timestamptz,text,bigint,text,bigint,bigint,text,boolean)',
      $old$where t.code <> 'partner.supplier_registration_pending'
    and notification_private.can_push($old$,
      $new$where t.retired_at is null
    and notification_private.can_push($new$),
    -- C. Synchronization, discovery and write targets by supplier.
    ('public.notification_work_sync_v1(text,bigint)',
      $old$v_result := notification_private.work_sync_one(v_type,p_subject);$old$,
      $new$v_result := case when v_type = 'partner.supplier_payment_unconfirmed'
      then notification_private.supplier_payment_sync_one(p_subject)
      else notification_private.work_sync_one(v_type,p_subject) end;$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$'inventory.low_stock',
    'sales.pos_unpaid_long','partner.supplier_payment_unconfirmed']);$old$,
      $new$'inventory.low_stock',
    'partner.supplier_payment_unconfirmed']);$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$  ), unpaid as (
    select 'sales.pos_unpaid_long'::text,r.id,row_number() over (order by r.id),3
    from public.pos_sales_receipts r
    where exists (select 1 from enabled e where e.type_code = 'sales.pos_unpaid_long')
      and r.payment_status = 1 and r.source = 'cukcuk' and r.is_canceled is not true
      and r.business_date >= v_today - 1 and coalesce(r.status_changed_at,r.ref_date) <= now() - interval '30 minutes'
      and not exists (select 1 from notification_private.work_subjects s
        where s.type_code = 'sales.pos_unpaid_long' and s.subject_id = r.id and s.active)
      and not exists (select 1 from notification_private.work_checks c where c.type_code = 'sales.pos_unpaid_long'
        and c.subject_id = r.id and case when c.failures = 0 then c.checked_at > now() - interval '10 minutes'
          else not notification_private.work_retry_due(c.failures,c.checked_at) end)
    order by r.id limit v_limit
$old$, ''),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$union all select * from missing union all select * from unpaid$old$,
      $new$union all select * from missing$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$    select 'partner.supplier_payment_unconfirmed'::text,p.id,row_number() over (order by p.id desc),5
    from public.ledger_payables p
    join public.ledger_transactions e on e.id = p.expense_transaction_id
    where exists (select 1 from enabled x where x.type_code = 'partner.supplier_payment_unconfirmed')
      and p.status in ('unpaid','partially_paid') and e.status = 'confirmed'
      and e.source_snapshot->>'paymentVerification' = 'pending'
      and not exists (select 1 from notification_private.work_subjects s
        where s.type_code = 'partner.supplier_payment_unconfirmed' and s.subject_id = p.id and s.active)
      and not exists (select 1 from notification_private.work_checks c where c.type_code = 'partner.supplier_payment_unconfirmed'
        and c.subject_id = p.id and c.checked_at >= coalesce(p.updated_at,p.created_at)
        and case when c.failures = 0
          then c.checked_at >= coalesce(p.updated_at,p.created_at) + interval '1 minute' or c.checked_at > now() - interval '1 minute'
          else not notification_private.work_retry_due(c.failures,c.checked_at) end)
    order by p.id desc limit v_limit
$old$,
      $new$    -- Suppliers with a purchase received 24 hours ago or more that was not decided yet (enabled type).
    select 'partner.supplier_payment_unconfirmed'::text,w.party_id,row_number() over (order by min(w.received_at),w.party_id),5
    from notification_private.supplier_payment_pending w
    where exists (select 1 from enabled x where x.type_code = 'partner.supplier_payment_unconfirmed')
      and w.received_at <= now() - interval '24 hours'
      and not exists (select 1 from notification_private.supplier_payment_items i
        where i.inventory_log_id = w.inventory_log_id and i.party_id = w.party_id and i.decided_at >= w.booked_at)
      and not exists (select 1 from notification_private.work_checks c where c.type_code = 'partner.supplier_payment_unconfirmed'
        and c.subject_id = w.party_id and case when c.failures = 0
          then c.checked_at >= greatest(w.received_at + interval '24 hours',w.booked_at) and c.checked_at > now() - interval '10 minutes'
          else not notification_private.work_retry_due(c.failures,c.checked_at) end)
    group by w.party_id order by min(w.received_at),w.party_id limit v_limit
$new$),
    ('public.notification_work_sync_targets_v1(text,bigint[])',
      $old$if p_kind not in ('purchase_log','ledger_candidate','payable_party','pos_receipt')$old$,
      $new$if p_kind not in ('purchase_log','ledger_candidate','payable_party')$new$),
    ('public.notification_work_sync_targets_v1(text,bigint[])',
      $old$      select s.type_code,s.subject_id from notification_private.work_subjects s
      join public.ledger_payables p on p.id = s.subject_id
      where p_kind = 'payable_party' and s.type_code = 'partner.supplier_payment_unconfirmed' and s.active
        and p.party_id = any(p_ids)
      union all
      select 'sales.pos_unpaid_long',r.id from public.pos_sales_receipts r where p_kind = 'pos_receipt' and r.id = any(p_ids)
$old$,
      $new$      select s.type_code,s.subject_id from notification_private.work_subjects s
      where p_kind = 'payable_party' and s.type_code = 'partner.supplier_payment_unconfirmed' and s.active
        and s.subject_id = any(p_ids)
      union all
      -- A corrected or cancelled purchase: the current supplier occurrence it belongs to.
      select s.type_code,s.subject_id from public.inventory_logs l
      join notification_private.supplier_payment_items i on i.inventory_log_id = coalesce(l.correction_of_inventory_log_id,l.id)
      join notification_private.work_subjects s on s.type_code = 'partner.supplier_payment_unconfirmed'
        and s.subject_id = i.party_id and s.generation = i.generation and s.active
      where p_kind = 'purchase_log' and l.id = any(p_ids)
$new$)
  ) p(signature,anchor,replacement) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,'')) <> length(change.anchor) then
      raise exception 'Unexpected notification baseline: % (%)',change.signature,left(change.anchor,60);
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

revoke all on notification_private.supplier_payment_items,notification_private.supplier_payment_pending
  from public,anon,authenticated,service_role;
revoke all on function notification_private.supplier_alias_channel_steady(jsonb,boolean),
  notification_private.supplier_alias_receipt_valid(bigint,bigint,bigint,text),
  notification_private.supplier_alias_push_current(text,text,timestamptz),
  notification_private.supplier_payment_ended(bigint),
  notification_private.supplier_payment_continuous(bigint,integer,timestamptz,timestamptz),
  notification_private.supplier_payment_since(bigint),notification_private.supplier_payment_due(bigint),
  notification_private.supplier_payment_open(bigint,integer),notification_private.supplier_payment_sync_one(bigint)
from public,anon,authenticated,service_role;

commit;
