-- Read-only dashboard projection. All changes to classifications and reviews use
-- an Owner/Master-reviewed, service-only RPC. Installation inserts no records.
create table public.ledger_dashboard_cash_classifications (
  id bigint generated always as identity primary key,
  month date not null,
  transaction_id bigint not null references public.ledger_transactions(id),
  related_transaction_id bigint references public.ledger_transactions(id),
  kind text not null check (kind in ('supplier_payment','supplier_difference','payroll_advance','noncash_writeoff','settlement_discount','insurance_payment')),
  amount numeric(18,3) not null check (amount <> 0 and amount <> 'NaN'::numeric),
  evidence_audit_id bigint not null references public.ledger_audit_logs(id),
  legacy_evidence jsonb,
  source_digest text not null,
  registered_by bigint not null references public.users(id),
  registered_at timestamptz not null default now(),
  revoked_by bigint references public.users(id),
  revoked_at timestamptz,
  check (transaction_id is distinct from related_transaction_id),
  check ((kind in ('noncash_writeoff','settlement_discount')) = (related_transaction_id is not null)),
  check (amount > 0 or kind = 'supplier_difference'),
  check ((revoked_at is null) = (revoked_by is null))
);
create unique index ledger_dashboard_cash_classifications_active
  on public.ledger_dashboard_cash_classifications(transaction_id) where revoked_at is null;
create unique index ledger_dashboard_cash_classifications_evidence
  on public.ledger_dashboard_cash_classifications(evidence_audit_id) where revoked_at is null;
create unique index ledger_dashboard_cash_classifications_pos_payment
  on public.ledger_dashboard_cash_classifications((legacy_evidence->>'paymentId'))
  where kind='noncash_writeoff' and legacy_evidence is not null and revoked_at is null;
create index ledger_dashboard_cash_classifications_related
  on public.ledger_dashboard_cash_classifications(related_transaction_id) where related_transaction_id is not null and revoked_at is null;
create index ledger_dashboard_cash_classifications_month on public.ledger_dashboard_cash_classifications(month) where revoked_at is null;

create table public.ledger_dashboard_cash_review_events (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  month date not null,
  actor_user_id bigint not null references public.users(id),
  action text not null check (action in ('register','revoke','review')),
  payload jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default now()
);
create index ledger_dashboard_cash_review_month on public.ledger_dashboard_cash_review_events(month,id desc);

alter table public.ledger_dashboard_cash_classifications enable row level security;
alter table public.ledger_dashboard_cash_review_events enable row level security;
revoke all on public.ledger_dashboard_cash_classifications, public.ledger_dashboard_cash_review_events from public, anon, authenticated, service_role;

create schema ledger_dashboard_cash_private;
revoke all on schema ledger_dashboard_cash_private from public, anon, authenticated, service_role;

create function ledger_dashboard_cash_private.source_digest(p_ids bigint[]) returns text
language sql stable set search_path=pg_catalog set timezone='UTC' as $$
  select md5(jsonb_build_array(
    (select jsonb_agg(to_jsonb(t) order by t.id) from public.ledger_transactions t where t.id=any(p_ids)),
    (select jsonb_agg(jsonb_build_array(m.id,m.transaction_id,m.fund_account_id,m.amount,f.is_business_fund,f.code,f.type) order by m.id)
     from public.ledger_movements m join public.ledger_fund_accounts f on f.id=m.fund_account_id where m.transaction_id=any(p_ids))
  )::text)
$$;

create function ledger_dashboard_cash_private.month_digest(p_month date) returns text
language sql stable set search_path=pg_catalog as $$
  select md5(ledger_dashboard_cash_private.source_digest(array(
    select t.id from public.ledger_transactions t where t.business_date>=p_month and t.business_date<p_month+interval '1 month'
  )) || ':' || coalesce((select string_agg(c.transaction_id::text||':'||c.apply_id::text,',' order by c.transaction_id)
    from ledger_revenue_private.claims c join public.ledger_transactions t on t.id=c.transaction_id
    where t.business_date>=p_month and t.business_date<p_month+interval '1 month'),''))
$$;

create function ledger_dashboard_cash_private.reversed(p_ids bigint[]) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select 1 from public.ledger_transactions r join public.ledger_movements m on m.transaction_id=r.id
    where r.correction_of_id=any(p_ids) and r.status='confirmed' and r.economic_effect_sign=-1 and m.amount<>0)
$$;

create function ledger_dashboard_cash_private.fund_net(p_id bigint) returns numeric
language sql stable set search_path=pg_catalog as $$
  select coalesce(sum(m.amount),0) from public.ledger_movements m join public.ledger_fund_accounts f on f.id=m.fund_account_id
  where m.transaction_id=p_id and f.is_business_fund and f.type<>'card_clearing' and f.code<>'card_clearing'
$$;

-- Legacy audits are retained verbatim. An explicit reviewed link is accepted
-- only when the transaction facts corroborate the referenced source.
create function ledger_dashboard_cash_private.legacy_link_matches(
  p_kind text, p_primary public.ledger_transactions, p_related public.ledger_transactions,
  p_audit public.ledger_audit_logs, p_proof jsonb
) returns boolean language plpgsql stable set search_path=pg_catalog as $$
declare
  v_receipt bigint;
  v_payment bigint;
begin
  if jsonb_typeof(p_proof) is distinct from 'object'
    or coalesce(p_audit.after_snapshot ? 'relatedTransactionId',false) then return false; end if;
  if p_kind='noncash_writeoff' then
    if jsonb_typeof(p_proof->'receiptId') is distinct from 'number'
      or jsonb_typeof(p_proof->'paymentId') is distinct from 'number'
      or p_proof->>'receiptId' !~ '^[1-9][0-9]{0,18}$'
      or p_proof->>'paymentId' !~ '^[1-9][0-9]{0,18}$' then return false; end if;
    v_receipt := (p_proof->>'receiptId')::bigint;
    v_payment := (p_proof->>'paymentId')::bigint;
    return p_proof=jsonb_build_object('receiptId',v_receipt,'paymentId',v_payment)
      and p_related.source_type='pos_sales_daily_payment'
      and p_related.source_key='pos:'||to_char(p_related.business_date,'YYYY-MM-DD')||':cash'
      and p_related.source_snapshot->>'bucket'='cash'
      and p_related.source_snapshot @> jsonb_build_object('payments',jsonb_build_array(
        jsonb_build_object('receiptId',v_receipt,'paymentId',v_payment,'paymentAmount',p_primary.amount)
      ))
      and exists (
        select 1 from public.pos_sales_receipts r join public.pos_sales_receipt_payments p on p.receipt_id=r.id
        where r.id=v_receipt and p.id=v_payment and r.business_date=p_related.business_date
          and p.business_date=r.business_date and r.payment_status=3 and r.is_canceled is not true
          and r.receive_amount=0 and p.amount=p_primary.amount
      );
  elsif p_kind='settlement_discount' then
    if p_proof is distinct from jsonb_build_object('originalPaymentAmount',p_related.amount)
      or p_primary.party_id is null or p_primary.party_id is distinct from p_related.party_id
      or p_primary.business_date is distinct from p_related.business_date then return false; end if;
    return exists (
      select 1 from public.ledger_movements m
      join public.ledger_movements paid on paid.transaction_id=p_related.id and paid.fund_account_id=m.fund_account_id
      join public.ledger_fund_accounts f on f.id=m.fund_account_id and f.is_business_fund and f.type='cash'
      where m.transaction_id=p_primary.id and m.amount=p_primary.amount and paid.amount=-p_related.amount
        and (select count(*) from public.ledger_movements where transaction_id=m.transaction_id)=1
        and (select count(*) from public.ledger_movements where transaction_id=paid.transaction_id)=1
    ) and (
      select count(distinct t.id)=1 and coalesce(bool_or(t.id=p_related.id),false)
      from regexp_matches(concat_ws(' ',p_audit.reason,p_audit.before_snapshot::text,p_audit.after_snapshot::text),
        '#([0-9]+)', 'g') ref
      join public.ledger_transactions t on t.id::text=ref[1] and t.type='payable_payment' and t.status='confirmed'
        and t.party_id=p_primary.party_id and t.business_date=p_primary.business_date
    );
  end if;
  return false;
end $$;

create function ledger_dashboard_cash_private.valid(c public.ledger_dashboard_cash_classifications) returns boolean
language sql stable set search_path=pg_catalog as $$
  select c.source_digest=ledger_dashboard_cash_private.source_digest(array[c.transaction_id,c.related_transaction_id])
    and not ledger_dashboard_cash_private.reversed(array[c.transaction_id,c.related_transaction_id])
    and not exists(select 1 from ledger_revenue_private.claims r where r.transaction_id in (c.transaction_id,c.related_transaction_id))
    and (c.legacy_evidence is null or exists(
      select 1 from public.ledger_transactions t
      join public.ledger_transactions related on related.id=c.related_transaction_id
      join public.ledger_audit_logs a on a.id=c.evidence_audit_id and a.entity_type='transaction' and a.entity_id=t.id
      where t.id=c.transaction_id
        and ledger_dashboard_cash_private.legacy_link_matches(c.kind,t,related,a,c.legacy_evidence)
    ))
$$;

-- The two write paths share the revenue month/transaction locks. Reject a new
-- revenue claim in either direction instead of letting one projection win.
create function ledger_dashboard_cash_private.protect_revenue_claim() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select 1 from public.ledger_dashboard_cash_classifications c where c.revoked_at is null
    and new.transaction_id in (c.transaction_id,c.related_transaction_id)) then
    raise check_violation using message='LEDGER_DASHBOARD_CASH_ACTIVE_SOURCE';
  end if;
  return new;
end $$;
create trigger ledger_dashboard_cash_revenue_claim_guard before insert or update on ledger_revenue_private.claims
  for each row execute function ledger_dashboard_cash_private.protect_revenue_claim();

create function public.ledger_dashboard_cash_review_v1(p_action text,p_month date,p_request_id uuid,p_actor_user_id bigint,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  v_prior public.ledger_dashboard_cash_review_events%rowtype;
  v_primary public.ledger_transactions%rowtype;
  v_related public.ledger_transactions%rowtype;
  v_target public.ledger_dashboard_cash_classifications%rowtype;
  v_audit public.ledger_audit_logs%rowtype;
  v_id bigint;
  v_ids bigint[];
  v_expected bigint[];
  v_amount numeric;
  v_net numeric;
  v_related_net numeric;
  v_evidence bigint;
  v_legacy jsonb;
  v_kind text;
  v_reason text;
  v_result jsonb;
begin
  if not exists(select 1 from public.users where id=p_actor_user_id and is_active and app_login_enabled
      and lower(role::text) in ('owner','master')) then
    return jsonb_build_object('status','forbidden');
  end if;
  if p_month is null or p_month<>date_trunc('month',p_month)::date or p_request_id is null
    or coalesce(p_action,'') not in ('register','revoke','review')
    or jsonb_typeof(p_payload) is distinct from 'object' then raise exception 'CASH_INVALID_REQUEST'; end if;
  v_reason := btrim(coalesce(p_payload->>'reason',''));
  if length(v_reason) not between 12 and 2000 then raise exception 'CASH_EVIDENCE_REASON_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtext('ledger_dashboard_cash_request'),hashtext(p_request_id::text));
  select * into v_prior from public.ledger_dashboard_cash_review_events where request_id=p_request_id;
  if found then
    if (v_prior.month,v_prior.actor_user_id,v_prior.action,v_prior.payload) is distinct from (p_month,p_actor_user_id,p_action,p_payload)
      then raise exception 'CASH_REQUEST_CONFLICT'; end if;
    return v_prior.result;
  end if;
  perform ledger_revenue_private.lock_month(p_month);
  perform public.ledger_assert_month_open_v1(p_month);

  if p_action='register' then
    v_ids := array[(p_payload->>'transactionId')::bigint,(p_payload->>'relatedTransactionId')::bigint];
    v_evidence := (p_payload->>'auditId')::bigint;
    v_legacy := p_payload->'legacyEvidence';
    v_kind := p_payload->>'kind';
    v_amount := (p_payload->>'amount')::numeric;
    if v_ids[1] is null or v_ids[1]=v_ids[2] or v_kind is null or v_kind not in
      ('supplier_payment','supplier_difference','payroll_advance','noncash_writeoff','settlement_discount','insurance_payment')
      or v_amount is null or v_amount in (0,'NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric) or scale(v_amount)>3
      or (v_amount<0 and v_kind<>'supplier_difference')
      or ((v_kind in ('noncash_writeoff','settlement_discount')) is distinct from (v_ids[2] is not null))
      then raise exception 'CASH_INVALID_CLASSIFICATION'; end if;
    -- Lock the parents in the same order as revenue claims. NOWAIT on movement
    -- rows avoids waiting on a writer that already holds one and needs its parent.
    perform 1 from public.ledger_transactions where id=any(v_ids) order by id for update;
    perform 1 from public.ledger_movements where transaction_id=any(v_ids) order by id for share nowait;
    select * into v_primary from public.ledger_transactions where id=v_ids[1];
    select * into v_related from public.ledger_transactions where id=v_ids[2];
    if v_primary.id is null or v_primary.status<>'confirmed' or v_primary.economic_effect_sign<>1
      or v_primary.amount<>abs(v_amount)
      or v_primary.source_type in ('owner_investment','owner_investment_recovery','owner_settlement_payment')
      or coalesce(v_primary.source_key like 'owner-capital-recovery:%' or v_primary.source_key like 'owner-capital-recovery-pending:%',false)
      or v_primary.business_date not between p_month and (p_month+interval '1 month - 1 day')::date
      or (v_ids[2] is not null and (v_related.id is null or v_related.status<>'confirmed' or v_related.economic_effect_sign<>1
        or v_related.business_date not between p_month and (p_month+interval '1 month - 1 day')::date))
      or ledger_dashboard_cash_private.reversed(v_ids)
      or exists(select 1 from ledger_revenue_private.claims where transaction_id=any(v_ids))
      or exists(select 1 from public.ledger_dashboard_cash_classifications where revoked_at is null
        and (transaction_id=any(v_ids) or related_transaction_id=any(v_ids) or evidence_audit_id=v_evidence))
      then raise exception 'CASH_SOURCE_UNAVAILABLE'; end if;
    select * into v_audit from public.ledger_audit_logs a where a.id=v_evidence and a.entity_type='transaction'
      and a.entity_id=v_primary.id and a.action not in ('dashboard_cash_register','dashboard_cash_revoke','dashboard_cash_review')
      for share nowait;
    if not found then raise exception 'CASH_AUDIT_SOURCE_MISMATCH'; end if;
    if v_legacy is not null then
      if not coalesce(ledger_dashboard_cash_private.legacy_link_matches(v_kind,v_primary,v_related,v_audit,v_legacy),false)
        then raise exception 'CASH_LEGACY_EVIDENCE_MISMATCH'; end if;
      if v_kind='noncash_writeoff' then
        -- Take the same receipt -> payment order as POS corrections. Verify
        -- again after locking so a concurrent source update cannot sneak in.
        perform 1 from public.pos_sales_receipts where id=(v_legacy->>'receiptId')::bigint for share nowait;
        perform 1 from public.pos_sales_receipt_payments where id=(v_legacy->>'paymentId')::bigint for share nowait;
        if not coalesce(ledger_dashboard_cash_private.legacy_link_matches(v_kind,v_primary,v_related,v_audit,v_legacy),false)
          then raise exception 'CASH_LEGACY_EVIDENCE_MISMATCH'; end if;
      end if;
    elsif v_ids[2] is not null and v_audit.after_snapshot->>'relatedTransactionId' is distinct from v_ids[2]::text then
      raise exception 'CASH_AUDIT_SOURCE_MISMATCH';
    end if;
    v_net := ledger_dashboard_cash_private.fund_net(v_ids[1]);
    v_related_net := ledger_dashboard_cash_private.fund_net(v_ids[2]);
    if not coalesce(case v_kind
      when 'noncash_writeoff' then v_primary.type='expense' and v_primary.amount=v_amount and v_net=-v_amount
        and v_related.type='sales' and v_related.amount>=v_amount and v_related_net>=v_amount
      when 'settlement_discount' then v_primary.type='income' and v_primary.amount=v_amount and v_net=v_amount
        and v_related.type='payable_payment' and v_related_net=-v_related.amount and v_related_net<=-v_amount
      when 'payroll_advance' then v_primary.type in ('balance_adjustment','payroll_payment') and v_net=-v_amount
        and (v_primary.type='balance_adjustment' or coalesce(v_primary.source_snapshot->>'paymentKind'='advance',false)
          or coalesce(v_primary.source_key ~ '^payroll-advance-payment:[0-9]{4}-[0-9]{2}-[0-9]{2}:user:[0-9]+(:[0-9a-f-]{36})?$',false))
      when 'insurance_payment' then v_primary.type='expense' and v_net=-v_amount and exists(
        select 1 from public.ledger_categories where id=v_primary.category_id and kind='expense' and name='보험')
      else v_primary.type in ('balance_adjustment','expense') and v_net=-v_amount
      end,false) then raise exception 'CASH_INELIGIBLE_MOVEMENT'; end if;
    insert into public.ledger_dashboard_cash_classifications(month,transaction_id,related_transaction_id,kind,amount,evidence_audit_id,legacy_evidence,source_digest,registered_by)
    values(p_month,v_ids[1],v_ids[2],v_kind,v_amount,v_evidence,v_legacy,ledger_dashboard_cash_private.source_digest(v_ids),p_actor_user_id)
    returning id into v_id;
    v_result := jsonb_build_object('status','registered','classificationId',v_id::text);
  elsif p_action='revoke' then
    select * into v_target from public.ledger_dashboard_cash_classifications
      where id=(p_payload->>'classificationId')::bigint and month=p_month and revoked_at is null for update;
    if not found then raise exception 'CASH_CLASSIFICATION_NOT_ACTIVE'; end if;
    update public.ledger_dashboard_cash_classifications set revoked_at=now(),revoked_by=p_actor_user_id where id=v_target.id;
    v_result := jsonb_build_object('status','revoked','classificationId',v_target.id::text);
  else
    if jsonb_typeof(p_payload->'classificationIds') is distinct from 'array' then raise exception 'CASH_REVIEW_SET_REQUIRED'; end if;
    select coalesce(array_agg(value::bigint order by value::bigint),'{}') into v_expected
      from jsonb_array_elements_text(p_payload->'classificationIds');
    select coalesce(array_agg(c.id order by c.id),'{}') into v_ids
      from public.ledger_dashboard_cash_classifications c where c.month=p_month and c.revoked_at is null;
    if v_ids is distinct from v_expected or exists(select 1 from public.ledger_dashboard_cash_classifications c
      where c.id=any(v_ids) and not ledger_dashboard_cash_private.valid(c)) then raise exception 'CASH_REVIEW_SET_CHANGED'; end if;
    v_result := jsonb_build_object('status','reviewed','sourceDigest',ledger_dashboard_cash_private.month_digest(p_month));
  end if;

  insert into public.ledger_dashboard_cash_review_events(request_id,month,actor_user_id,action,payload,result)
    values(p_request_id,p_month,p_actor_user_id,p_action,p_payload,v_result) returning id into v_id;
  insert into public.ledger_audit_logs(actor_user_id,action,entity_type,entity_id,after_snapshot,reason)
    values(p_actor_user_id,'dashboard_cash_'||p_action,'dashboard_cash_review',v_id,
      jsonb_build_object('month',p_month,'submission',p_payload,'result',v_result),v_reason);
  return v_result;
end $$;

create function public.ledger_dashboard_cash_projection_v1(p_from date,p_end date)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
  with entries as materialized (
    select c.*,ledger_dashboard_cash_private.valid(c) as valid
    from public.ledger_dashboard_cash_classifications c
    where c.month=p_from and c.revoked_at is null and p_end=(p_from+interval '1 month')::date
  ), latest as (
    select action,result from public.ledger_dashboard_cash_review_events where month=p_from order by id desc limit 1
  )
  select jsonb_build_object('records',coalesce(jsonb_agg(jsonb_build_object(
    'id',id::text,'transaction_id',transaction_id::text,'related_transaction_id',related_transaction_id::text,
    'kind',kind,'amount',amount,'evidence_audit_id',evidence_audit_id::text
  ) order by id) filter(where valid),'[]'::jsonb),
  'invalid',count(*) filter(where not valid),
  'review',coalesce((select case when action<>'review' then 'pending'
    when result->>'sourceDigest'=ledger_dashboard_cash_private.month_digest(p_from) then 'confirmed' else 'stale' end from latest),'pending'))
  from entries
$$;
revoke all on function public.ledger_dashboard_cash_projection_v1(date,date),
  public.ledger_dashboard_cash_review_v1(text,date,uuid,bigint,jsonb) from public,anon,authenticated;
grant execute on function public.ledger_dashboard_cash_projection_v1(date,date),
  public.ledger_dashboard_cash_review_v1(text,date,uuid,bigint,jsonb) to service_role;
