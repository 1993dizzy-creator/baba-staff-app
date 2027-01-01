-- BABA-LEDGER-TRUNG-DONG-01. Installation only: no ledger row is written here.
-- GPT runs ledger_settle_trung_dong_owner_balance_v1 separately, after the
-- compatible application is live. Coca-Cola's anchor #1, settlement and results
-- stay as they are; only the lookups that assumed a single anchor now name it.
begin;
set local lock_timeout='5s';

-- Exactly two Owner-confirmed balances may exist. The first line is Coca-Cola's
-- original condition, unchanged.
alter table public.ledger_payable_balance_anchors drop constraint coca_owner_anchor_scope;
alter table public.ledger_payable_balance_anchors add constraint owner_balance_anchor_scope check((
  (party_id=5 and business_date=date '2026-11-17' and owner_balance=4982000 and app_balance=4647952
    and evidence_kind='owner_confirmation' and source_unverified=true)
  or (party_id=12 and business_date=date '2026-12-28' and owner_balance=454000 and app_balance=-448100
    and evidence_kind='owner_confirmation' and source_unverified=true)) is true);

-- The anchor table above bounds the possible anchors; the foreign key, the
-- primary key and both unique keys of the link table are kept.
alter table public.ledger_payable_anchor_settlements drop constraint ledger_payable_anchor_settlements_anchor_id_check;

alter table public.ledger_transactions drop constraint owner_payable_settlement_scope;
alter table public.ledger_transactions add constraint owner_payable_settlement_scope check(
 type<>'owner_payable_settlement' or (
  recognition_month is null and category_id is null and correction_of_id is null and economic_effect_sign=1
  and source_type='owner_payable_balance_settlement'
  and source_snapshot @> '{"nonCash":true,"sourceUnverified":true}'::jsonb
  and ((party_id=5 and business_date=date '2026-11-17' and amount=334048
      and source_key='owner-payable-anchor:1:settlement'
      and source_snapshot @> '{"ownerBalanceAnchorId":1}'::jsonb)
    or (party_id=12 and business_date=date '2026-12-28' and amount=902100
      and source_key='owner-payable-anchor:party-12:2026-12-28:settlement'
      and jsonb_typeof(source_snapshot->'ownerBalanceAnchorId')='number'
      and not source_snapshot @> '{"ownerBalanceAnchorId":1}'::jsonb))) is true);

-- Same body as 20261119085058; only the anchor lookup names Coca-Cola.
create or replace function public.ledger_coca_payable_balance_v1(p_through_date date) returns numeric
language sql stable security invoker set search_path=pg_catalog,public as $$
 select coalesce(sum(greatest(p.original_amount-coalesce((select sum(a.allocated_amount)
   from public.ledger_payable_allocations a join public.ledger_transactions t on t.id=a.payment_transaction_id
   where a.payable_id=p.id and t.status='confirmed' and
     (case when t.source_snapshot->'prepayment'='true'::jsonb and t.business_date<=date '2026-11-17'
       and e.business_date<=date '2026-11-17'
       and a.created_at>(select created_at from public.ledger_payable_balance_anchors where party_id=5)
       then ((a.created_at at time zone 'Asia/Ho_Chi_Minh')-interval '3 hours')::date
       else t.business_date end)<=p_through_date),0),0)),0)
 from public.ledger_payables p join public.ledger_transactions e on e.id=p.expense_transaction_id
 where p.party_id=5 and p.status<>'cancelled' and e.status='confirmed'
   and e.type<>'owner_payable_settlement' and e.business_date<=p_through_date
   and coalesce(e.source_snapshot->>'paymentVerification','')<>'pending'
$$;

-- No Trung Dong anchor: nothing to check. An anchor without its one intact
-- noncash payable is a HOLD, never a silently different debt.
create function public.ledger_trung_dong_owner_settlement_check_v1() returns void
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare v_anchor bigint;
begin
 select id into v_anchor from public.ledger_payable_balance_anchors where party_id=12;
 if not found then return;end if;
 if not exists(select 1 from public.ledger_payable_anchor_settlements s
   join public.ledger_payables p on p.id=s.payable_id
   join public.ledger_transactions e on e.id=s.transaction_id and e.id=p.expense_transaction_id
   where s.anchor_id=v_anchor and p.party_id=12 and p.original_amount=902100 and p.status<>'cancelled'
     and e.type='owner_payable_settlement' and e.status='confirmed' and e.party_id=12
     and e.source_snapshot->'ownerBalanceAnchorId'=to_jsonb(v_anchor)
     and not exists(select 1 from public.ledger_movements m where m.transaction_id=e.id)
     and (select coalesce(sum(a.allocated_amount),0) from public.ledger_payable_allocations a where a.payable_id=p.id)<=902100) then
   raise exception 'OWNER_PAYABLE_SETTLEMENT_INVALID';
 end if;
end $$;
revoke all on function public.ledger_trung_dong_owner_settlement_check_v1() from public,anon,authenticated,service_role;

-- Coca-Cola's adjustment is unchanged. Trung Dong adds nothing here: its payable
-- is an ordinary row of the preflight sum, so adding it again would double it.
create or replace function public.ledger_owner_payable_anchor_adjustment_v1(p_through_date date) returns numeric
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare v_anchor public.ledger_payable_balance_anchors%rowtype;v_legacy numeric;v_adjustment numeric;
begin
 if p_through_date>=date '2026-12-28' then perform public.ledger_trung_dong_owner_settlement_check_v1();end if;
 select * into v_anchor from public.ledger_payable_balance_anchors where party_id=5 and business_date<=p_through_date;
 if not found then return 0;end if;
 if public.ledger_coca_payable_balance_v1(v_anchor.business_date)<>v_anchor.app_balance then
   raise exception 'PAYABLE_BALANCE_ANCHOR_BASELINE_DRIFT';end if;
 v_adjustment:=case when exists(select 1 from public.ledger_payable_anchor_settlements where anchor_id=v_anchor.id) then 0 else v_anchor.adjustment_amount end;
 select coalesce(sum(p.original_amount-coalesce((select sum(a.allocated_amount)
   from public.ledger_payable_allocations a join public.ledger_transactions t on t.id=a.payment_transaction_id
   where a.payable_id=p.id and t.business_date<=p_through_date),0)),0) into v_legacy
 from public.ledger_payables p join public.ledger_transactions e on e.id=p.expense_transaction_id
 where p.party_id=5 and p.status<>'cancelled' and e.business_date<=p_through_date
   and coalesce(e.source_snapshot->>'paymentVerification','')<>'pending';
 return v_adjustment+public.ledger_coca_payable_balance_v1(p_through_date)
   +public.ledger_coca_owner_settlement_outstanding_v1(p_through_date)-v_legacy;
end $$;

-- One transaction: Owner balance evidence, one noncash payable of 902,100 and the
-- two missing allocations of payment #6790. Any failure leaves none of them.
-- The caller states party, date and balances; anything but the approved ones stops.
create function public.ledger_settle_trung_dong_owner_balance_v1(
 p_request_id uuid,p_party_id bigint,p_business_date date,p_owner_balance numeric,p_app_balance numeric,
 p_evidence_reference text,p_reason text,p_actor_user_id bigint)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public set lock_timeout='5s' as $$
declare
 v_anchor public.ledger_payable_balance_anchors%rowtype;v_link public.ledger_payable_anchor_settlements%rowtype;
 v_open numeric;v_unapplied numeric;v_snapshot jsonb;v_tx bigint;v_payable bigint;v_applied jsonb;
begin
 if not exists(select 1 from public.users where id=p_actor_user_id and lower(role::text) in('owner','master') and is_active and app_login_enabled) then
   return jsonb_build_object('status','forbidden');end if;
 if p_request_id is null then return jsonb_build_object('status','idempotency_key_required');end if;
 if p_party_id is distinct from 12 or p_business_date is distinct from date '2026-12-28'
   or p_owner_balance is distinct from 454000 or p_app_balance is distinct from -448100 then
   return jsonb_build_object('status','scope_mismatch');end if;
 if nullif(btrim(p_evidence_reference),'') is null or length(p_evidence_reference)>2000
   or nullif(btrim(p_reason),'') is null or length(p_reason)>2000 then return jsonb_build_object('status','invalid_input');end if;

 -- Request first, like every payment RPC; then the month-close and party locks.
 perform pg_advisory_xact_lock(hashtextextended('ledger-payable-request:'||p_request_id::text,0));
 perform pg_advisory_xact_lock(hashtext('ledger_month_close_serial'));
 perform pg_advisory_xact_lock(hashtext('ledger_month_close'),hashtext('2026-12-01'));
 perform pg_advisory_xact_lock(hashtext('ledger_month_close:2026-12'));
 perform pg_advisory_xact_lock(hashtextextended('ledger-payable-party:12',0));

 select * into v_anchor from public.ledger_payable_balance_anchors where party_id=12;
 if found then
   perform public.ledger_trung_dong_owner_settlement_check_v1();
   select * into v_link from public.ledger_payable_anchor_settlements where anchor_id=v_anchor.id;
   return jsonb_build_object('status','already_settled','anchorId',v_anchor.id,'transactionId',v_link.transaction_id,'payableId',v_link.payable_id);
 end if;
 if exists(select 1 from public.ledger_payable_payment_requests where request_id=p_request_id) then
   return jsonb_build_object('status','idempotency_conflict');end if;
 perform public.ledger_assert_month_open_v1(date '2026-12-01');
 -- Receipt writers do not take the party lock: hold them while the basis is read.
 lock table public.ledger_transactions,public.ledger_payables,public.ledger_payable_allocations,public.ledger_movements in share row exclusive mode;

 if not exists(select 1 from public.ledger_transactions where id=6790 and party_id=12 and type='payable_payment'
     and status='confirmed' and business_date=date '2026-12-31' and amount=15736000
     and operation_id='7cd84a12-7340-43a2-911d-ed694b4be72e'::uuid and source_snapshot->'prepayment'='true'::jsonb)
   or (select count(*) from public.ledger_movements where transaction_id=6790)<>1
   or not exists(select 1 from public.ledger_movements where id=3574 and transaction_id=6790 and fund_account_id=2 and amount=-15736000) then
   raise exception 'TRUNG_DONG_SETTLEMENT_PAYMENT_DRIFT';end if;
 -- The fingerprint covers which 278 payables were paid and with how much each.
 if (select count(*)<>278 or sum(allocated_amount)<>15287500
     or md5(string_agg(payable_id||':'||allocated_amount,',' order by payable_id))<>'24ef36d5aa451432c23bdaac26ae1cb6'
   from public.ledger_payable_allocations where payment_transaction_id=6790) then
   raise exception 'TRUNG_DONG_SETTLEMENT_ALLOCATION_DRIFT';end if;
 if not exists(select 1 from public.ledger_payables p join public.ledger_transactions e on e.id=p.expense_transaction_id
     where p.id=2407 and p.party_id=12 and p.expense_transaction_id=5359 and p.original_amount=40000 and p.status='partially_paid'
       and e.status='confirmed' and e.business_date=date '2026-11-25' and e.amount=40000)
   or (select coalesce(sum(allocated_amount),0) from public.ledger_payable_allocations where payable_id=2407)<>39600 then
   raise exception 'TRUNG_DONG_SETTLEMENT_PAYABLE_DRIFT';end if;
 -- -448,100 = every open payable through 12/28 minus every unapplied supplier payment.
 select coalesce(sum(p.original_amount-coalesce((select sum(a.allocated_amount) from public.ledger_payable_allocations a where a.payable_id=p.id),0)),0)
 into v_open from public.ledger_payables p join public.ledger_transactions e on e.id=p.expense_transaction_id
 where p.party_id=12 and p.status<>'cancelled' and e.status='confirmed' and e.business_date<=date '2026-12-28';
 select coalesce(sum(t.amount-coalesce((select sum(a.allocated_amount) from public.ledger_payable_allocations a where a.payment_transaction_id=t.id),0)),0)
 into v_unapplied from public.ledger_transactions t where t.party_id=12 and t.type='payable_payment' and t.status='confirmed';
 if v_open<>400 or v_unapplied<>448500 then raise exception 'TRUNG_DONG_SETTLEMENT_BASELINE_DRIFT';end if;

 select jsonb_build_object('payment',(select to_jsonb(t) from public.ledger_transactions t where id=6790),
   'movements',(select jsonb_agg(to_jsonb(m) order by id) from public.ledger_movements m where transaction_id=6790),
   'allocations',(select jsonb_agg(jsonb_build_array(id,payable_id,allocated_amount) order by id) from public.ledger_payable_allocations where payment_transaction_id=6790),
   'openPayable',(select to_jsonb(p) from public.ledger_payables p where id=2407),
   'openBefore',v_open,'unappliedPaymentBefore',v_unapplied,'settlementPaymentDate','2026-12-31',
   'paymentRecordUnchanged',true,'supplierStatementAvailable',false) into v_snapshot;
 insert into public.ledger_payable_balance_anchors(party_id,business_date,owner_balance,app_balance,evidence_reference,reason,created_by,baseline_snapshot)
 values(12,date '2026-12-28',454000,-448100,btrim(p_evidence_reference),btrim(p_reason),p_actor_user_id,v_snapshot) returning * into v_anchor;
 if v_anchor.adjustment_amount<>902100 then raise exception 'TRUNG_DONG_SETTLEMENT_AMOUNT_MISMATCH';end if;
 insert into public.ledger_audit_logs(actor_user_id,action,entity_type,entity_id,before_snapshot,after_snapshot,reason)
 values(p_actor_user_id,'owner_payable_balance_anchor_registered','payable_balance_anchor',v_anchor.id,
   jsonb_build_object('appBalance',-448100),to_jsonb(v_anchor),btrim(p_reason));

 insert into public.ledger_transactions(operation_id,type,occurred_at,business_date,amount,party_id,status,source_type,source_key,source_snapshot,source_fingerprint,source_synced_at,memo,created_by,confirmed_by)
 values(gen_random_uuid(),'owner_payable_settlement','2026-12-28T12:00:00+07',date '2026-12-28',902100,12,'confirmed',
   'owner_payable_balance_settlement','owner-payable-anchor:party-12:2026-12-28:settlement',
   jsonb_build_object('ownerBalanceAnchorId',v_anchor.id,'nonCash',true,'sourceUnverified',true,'supplierStatementAvailable',false,
     'basis','owner_confirmation','ownerBalance',454000,'appBalance',-448100,
     'item_name','기준잔액 정산분','item_name_vi','Điều chỉnh số dư công nợ'),
   md5('owner-payable-anchor:party-12:2026-12-28:settlement:'||to_jsonb(v_anchor)::text),now(),
   btrim(p_reason),p_actor_user_id,p_actor_user_id) returning id into v_tx;
 insert into public.ledger_payables(expense_transaction_id,party_id,original_amount,status) values(v_tx,12,902100,'unpaid') returning id into v_payable;
 insert into public.ledger_payable_anchor_settlements(anchor_id,transaction_id,payable_id,created_by,reason)
 values(v_anchor.id,v_tx,v_payable,p_actor_user_id,btrim(p_reason));

 -- The existing prepayment RPC keeps its own month, balance and duplicate guards.
 v_applied:=public.ledger_apply_supplier_prepayment_v1(p_request_id,12,jsonb_build_array(
   jsonb_build_object('prepaymentTransactionId',6790,'payableId',2407,'allocatedAmount',400),
   jsonb_build_object('prepaymentTransactionId',6790,'payableId',v_payable,'allocatedAmount',448100)),p_actor_user_id);
 if v_applied->>'status' is distinct from 'applied' then
   raise exception 'TRUNG_DONG_SETTLEMENT_APPLY_FAILED: %',coalesce(v_applied->>'status','null');end if;

 perform public.ledger_trung_dong_owner_settlement_check_v1();
 if (select count(*)<>280 or sum(allocated_amount)<>15736000 from public.ledger_payable_allocations where payment_transaction_id=6790)
   or (select sum(allocated_amount) from public.ledger_payable_allocations where payable_id=2407)<>40000
   or (select sum(allocated_amount) from public.ledger_payable_allocations where payable_id=v_payable)<>448100
   or (select status from public.ledger_payables where id=2407)<>'paid'
   or (select status from public.ledger_payables where id=v_payable)<>'partially_paid' then
   raise exception 'TRUNG_DONG_SETTLEMENT_RESULT_MISMATCH';end if;
 insert into public.ledger_audit_logs(actor_user_id,action,entity_type,entity_id,before_snapshot,after_snapshot,reason)
 values(p_actor_user_id,'owner_payable_balance_anchor_converted','payable_balance_anchor',v_anchor.id,to_jsonb(v_anchor),
   jsonb_build_object('anchorId',v_anchor.id,'transactionId',v_tx,'payableId',v_payable,'amount',902100,'nonCash',true,'sourceUnverified',true,
     'appliedPaymentTransactionId',6790,'applied',v_applied->'allocations','remainingBalance',454000,'legacyAdjustmentStillAdded',false),btrim(p_reason));
 return jsonb_build_object('status','settled','anchorId',v_anchor.id,'transactionId',v_tx,'payableId',v_payable,
   'adjustmentAmount',902100,'appliedAmount',448500,'remainingBalance',454000,
   'partyOutstanding',(select sum(p.original_amount-coalesce((select sum(a.allocated_amount) from public.ledger_payable_allocations a where a.payable_id=p.id),0))
     from public.ledger_payables p join public.ledger_transactions e on e.id=p.expense_transaction_id
     where p.party_id=12 and p.status<>'cancelled' and e.status='confirmed'));
end $$;
revoke all on function public.ledger_settle_trung_dong_owner_balance_v1(uuid,bigint,date,numeric,numeric,text,text,bigint) from public,anon,authenticated;
grant execute on function public.ledger_settle_trung_dong_owner_balance_v1(uuid,bigint,date,numeric,numeric,text,text,bigint) to service_role;

commit;
