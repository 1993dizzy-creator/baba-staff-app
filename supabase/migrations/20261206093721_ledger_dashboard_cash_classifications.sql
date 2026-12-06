-- Operational evidence is registered separately after review. This migration seeds no data.
create table public.ledger_dashboard_cash_classifications (
  id bigint generated always as identity primary key,
  transaction_id bigint not null references public.ledger_transactions(id),
  related_transaction_id bigint references public.ledger_transactions(id),
  kind text not null check (kind in ('supplier_payment','supplier_difference','payroll_advance','noncash_writeoff','settlement_discount','insurance_payment')),
  amount numeric(18,3) not null check (amount <> 0 and amount <> 'NaN'::numeric),
  evidence_audit_id bigint not null references public.ledger_audit_logs(id),
  evidence_reason text not null check (length(btrim(evidence_reason)) > 0),
  registered_by bigint not null references public.users(id),
  registered_at timestamptz not null default now(),
  revoked_by bigint references public.users(id),
  revoked_at timestamptz,
  revocation_reason text,
  check (transaction_id is distinct from related_transaction_id),
  check ((kind in ('noncash_writeoff','settlement_discount')) = (related_transaction_id is not null)),
  check (amount > 0 or kind = 'supplier_difference'),
  check ((revoked_at is null and revoked_by is null and revocation_reason is null)
      or (revoked_at is not null and revoked_by is not null and length(btrim(coalesce(revocation_reason,''))) > 0))
);
create unique index ledger_dashboard_cash_classifications_active
  on public.ledger_dashboard_cash_classifications(transaction_id) where revoked_at is null;
create index ledger_dashboard_cash_classifications_related
  on public.ledger_dashboard_cash_classifications(related_transaction_id) where related_transaction_id is not null;
alter table public.ledger_dashboard_cash_classifications enable row level security;
revoke all on public.ledger_dashboard_cash_classifications from public, anon, authenticated, service_role;

create function public.ledger_dashboard_cash_projection_v1(p_from date, p_end date)
returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',c.id::text, 'transaction_id',c.transaction_id::text, 'related_transaction_id',c.related_transaction_id::text,
    'kind',c.kind, 'amount',c.amount, 'evidence_audit_id',c.evidence_audit_id::text
  ) order by c.id),'[]'::jsonb)
  from public.ledger_dashboard_cash_classifications c
  join public.ledger_transactions t on t.id=c.transaction_id
  left join public.ledger_transactions related on related.id=c.related_transaction_id
  where p_end > p_from and p_end <= p_from + interval '1 month'
    and t.business_date >= p_from and t.business_date < p_end
    and c.revoked_at is null and t.status='confirmed'
    and (related.id is null or (related.status='confirmed' and related.business_date >= p_from and related.business_date < p_end))
    and not exists (
      select 1 from public.ledger_transactions reversal
      join public.ledger_movements m on m.transaction_id=reversal.id
      where reversal.correction_of_id in (t.id,related.id)
        and reversal.status='confirmed' and reversal.economic_effect_sign = -1
        and m.amount <> 0
    )
$$;
revoke all on function public.ledger_dashboard_cash_projection_v1(date,date) from public, anon, authenticated;
grant execute on function public.ledger_dashboard_cash_projection_v1(date,date) to service_role;
