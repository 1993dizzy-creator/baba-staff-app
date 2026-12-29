begin;

-- Serialize edits first. Before a change that can affect purchase posting,
-- take the original lock so incoming FK checks wait for the new policy.
do $migration$
declare
  target constant regprocedure := 'public.business_partner_update_v4(bigint,text,text,text,text,text,integer,bigint,bigint,text,text,text,boolean,bigint,bigint,integer[])'::regprocedure;
  declaration constant text := '  v_before jsonb;';
  old_read constant text := $old$
  select to_jsonb(p) into v_before
  from public.business_partners p where p.id = p_partner_id for update;$old$;
  new_read constant text := $read$
  select to_jsonb(p),
    (p.name, p.partner_type, p.partner_subtype_id, p.payment_mode,
     p.settlement_mode, p.settlement_rule, p.settlement_days,
     p.default_payment_term_days, p.default_fund_account_id, p.is_active)
    is distinct from
    (btrim(p_name), btrim(p_partner_type), p_partner_subtype_id, p_payment_mode,
     p_settlement_mode, p_settlement_rule, p_settlement_days,
     p_default_payment_term_days, p_default_fund_account_id, p_is_active)
    or not exists (
      select 1 from public.business_partner_ledger_parties link
      where link.business_partner_id = p.id
    )
  into v_before, v_requires_strong_lock
  from public.business_partners p where p.id = p_partner_id for no key update;$read$;
  update_clause constant text := '  update public.business_partners set';
  lock_before_update constant text := $lock$  if v_requires_strong_lock then
    perform p.id from public.business_partners p where p.id = p_partner_id for update;
  end if;

$lock$;
  definition text := replace(pg_get_functiondef(target), E'\r\n', E'\n');
begin
  if length(definition) - length(replace(definition, declaration, '')) <> length(declaration)
     or length(definition) - length(replace(definition, old_read, '')) <> length(old_read)
     or length(definition) - length(replace(definition, update_clause, '')) <> length(update_clause) then
    raise exception 'Unexpected business_partner_update_v4 definition';
  end if;

  definition := replace(definition, declaration, declaration || E'\n  v_requires_strong_lock boolean;');
  definition := replace(definition, old_read, new_read);
  execute replace(definition, update_clause, lock_before_update || update_clause);
end;
$migration$;

commit;
