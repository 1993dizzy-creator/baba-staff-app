-- BABA-NOTIFICATION-10B-LEDGER-MATCH-FIX-02: one change of receiving account answers for both POS lines it corrects.
-- Requires 20261223111500 and 20261229202246 (applied, not edited). Replaces one private function,
-- ledger_sheet_review_identity, in place: no new object, grant or caller, no row is read or written here, and nothing
-- is published or resolved by installing it.
--
-- An entry belongs to one case (entry_in_use). A receipt moved from one receiving account to another is one entry with
-- two movements, and the POS line of each account needs its own one: the second line could never be confirmed.
-- An entry of another case is now accepted only when all of this holds in the ledger and in the recorded cases:
--   * both are existing sales cases of the same business day, on two different accounts;
--   * the entry is in force, manual, a transfer booked as sheet-entry:<file>:<tab>:<day>:custody-... for that day, and
--     its net movements are the same amount, out of one of these two accounts and into the other. Each case therefore
--     has a movement of its own; a third case, or a second one on the same account, still finds the entry in use;
--   * a link that is new to this case: the case is open, the item is stated as matched, and the POS entry of each of
--     the two cases is in force on its own account and day. A link the case already has can be confirmed again, or
--     reopened, whatever happened to the other case.
-- Every other entry, and everything reached through payment allocations (linked), is refused as before. The amount on
-- the account of the case is checked by ledger_sheet_review_item, the rest of the identity by the same code as before.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $patch$
declare
  c_target constant regprocedure :=
    'notification_private.ledger_sheet_review_identity(notification_private.ledger_sheet_review_cases,jsonb)'::regprocedure;
  c_anchor constant text := replace($old$  if exists (select 1 from notification_private.ledger_sheet_review_cases x where x.kind = 'transaction' and x.source_key <> o->>'key'
      and x.entries && (v_new || v_linked)) then$old$,chr(13),'');
  v_definition text;
begin
  if (select md5(replace(p.prosrc,chr(13),'')) from pg_proc p where p.oid = c_target) <> '01ac3c1c183c07db8d4efcdd04b545cc' then
    raise exception 'Unexpected notification baseline: ledger_sheet_review_identity';
  end if;
  v_definition := replace(pg_get_functiondef(c_target),chr(13),'');
  if length(v_definition) - length(replace(v_definition,c_anchor,'')) <> length(c_anchor) then
    raise exception 'Unexpected notification baseline: ledger_sheet_review_identity anchor';
  end if;
  execute replace(v_definition,c_anchor,$new$  -- Except a corrected receiving account: one movement for the POS line of each of its two accounts.
  if exists (select 1 from notification_private.ledger_sheet_review_cases x cross join lateral unnest(x.entries) e
      where x.kind = 'transaction' and x.source_key <> o->>'key' and e = any(v_new || v_linked)
        and (e <> all(v_linked) and c.kind = 'transaction' and c.area = 'sales' and x.area = 'sales' and o->>'area' = 'sales'
          and x.date_from = c.date_from and (o->>'from')::date = c.date_from
          and o->>'sheetAccount' = c.sheet_account and x.sheet_account <> c.sheet_account
          and exists (select 1 from public.ledger_transactions t
            cross join lateral (select notification_private.ledger_sheet_review_facts('ledger_transaction',array[e]) f) y
            where t.id = e and t.type = 'transfer' and t.source_type = 'manual' and t.status = 'confirmed'
              and t.source_key ~ ('^sheet-entry:[^:]+:[0-9]{8}:' || c.date_from || ':custody-')
              and y.f->'entries' = jsonb_build_array(e) and y.f->>'businessDate' = c.date_from::text
              and y.f->>'account' in (c.sheet_account || '>' || x.sheet_account,x.sheet_account || '>' || c.sheet_account)
              and abs((y.f->'effects'->>c.sheet_account)::numeric) = (y.f->>'amount')::numeric
              and (y.f->'effects'->>c.sheet_account)::numeric = -(y.f->'effects'->>x.sheet_account)::numeric)
          and (e = any(c.entries) or (c.active and o->>'status' = 'matched'
            and not exists (select 1 from (values (c.entries,c.sheet_account),(x.entries,x.sheet_account)) s(ids,account)
              where not exists (select 1 from public.ledger_transactions p
                cross join lateral (select notification_private.ledger_sheet_review_facts('ledger_transaction',array[p.id]) f) y
                where p.id = any(s.ids) and p.type = 'sales' and p.source_type = 'pos_sales_daily_payment'
                  and y.f->'entries' = jsonb_build_array(p.id) and y.f->>'businessDate' = c.date_from::text
                  and y.f->>'account' = s.account and (y.f->'effects'->>s.account)::numeric > 0))))) is not true) then$new$);
end
$patch$;

commit;
