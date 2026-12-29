-- BABA-NOTIFICATION-10B-LEDGER-MATCH-FIX-01: a POS receipt line that was put right with entries of other types.
-- Requires 20261223111500 (applied, not edited). Replaces one private function, ledger_sheet_review_item, in place:
-- no new object, grant or caller, no row is read or written here, and nothing is published or resolved by installing it.
--
-- The entries of one sheet line had to be of one type, and their amounts were added up without direction. A POS line
-- corrected with an income, a change of receiving account and a balance adjustment could therefore never be confirmed.
-- For such a set, and only when every condition holds, the APP amount is what the entries really moved on the
-- account of the case, with its sign:
--   * an existing sales case, same business day and account, and relation.id is the POS entry the case is about;
--   * every other entry is new to a round that is still open and is stated as matched, or already belongs to the case
--     (so that a confirmed line can be reported again, or reopened). A difference never brings entries in;
--   * each entry is in force, on that business day, moves its whole amount on that account and, when not the POS entry,
--     is a manual entry booked for the sheet of that day:
--       income              sheet-entry:<file>:<tab>:<day>:income-...
--       balance_adjustment  sheet-entry:<file>:<tab>:<day>:balance-...  or  sheet-recon:<day>:pos-cash|pos-manual-confirmed:...
--       transfer            sheet-entry:<file>:<tab>:<day>:custody-...  (receiving account corrected; a real transfer is
--                           a sheet line of its own)
-- Any other mixture is refused as before (relation_area). Amount, day, account, identity of the case, entries in use or
-- ambiguous, sheet changes and the completeness of the run are checked by the same code as for a single entry.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $patch$
declare
  c_target constant regprocedure := 'notification_private.ledger_sheet_review_item(jsonb,date,date,timestamptz)'::regprocedure;
  c_anchor constant text := '    -- The object must be work of the stated area.';
  v_definition text;
begin
  if (select md5(replace(p.prosrc,chr(13),'')) from pg_proc p where p.oid = c_target) <> '3d25ecfb90ba3e0a03fbc8fbb7468cb3' then
    raise exception 'Unexpected notification baseline: ledger_sheet_review_item';
  end if;
  v_definition := replace(pg_get_functiondef(c_target),chr(13),'');
  if length(v_definition) - length(replace(v_definition,c_anchor,'')) <> length(c_anchor) then
    raise exception 'Unexpected notification baseline: ledger_sheet_review_item anchor';
  end if;
  execute replace(v_definition,c_anchor,$new$    -- Entries of several types: a corrected POS line of an existing sales case, by its net movement on that account.
    if v_area = 'sales' and v_kind = 'ledger_transaction' and cardinality(v_ids) > 1 and v_facts->'areas' = '[]'::jsonb then
      v_facts := coalesce((
        select v_facts || jsonb_build_object('areas',jsonb_build_array('sales'),'basis','direct','account',c.sheet_account,
            'amount',v_facts->'effects'->c.sheet_account,'effects',jsonb_build_object(c.sheet_account,v_facts->'effects'->c.sheet_account))
          from notification_private.ledger_sheet_review_cases c
          where c.source_key = v_key and c.kind = 'transaction' and c.area = 'sales' and c.date_from = v_date
            and c.sheet_account = v_account and v_id = any(c.entries)
            and (v_ids <@ c.entries or (c.active and v_status = 'matched'))
            and (v_facts->'effects'->>c.sheet_account)::numeric > 0
            and not exists (select 1 from unnest(v_ids) i join public.ledger_transactions t on t.id = i
              cross join lateral (select notification_private.ledger_sheet_review_facts('ledger_transaction',array[i]) f) x
              cross join lateral (select (x.f->'effects'->>c.sheet_account)::numeric moved) m
              where (x.f->'entries' = jsonb_build_array(i) and x.f->>'businessDate' = v_date::text
                and abs(m.moved) = abs((x.f->>'amount')::numeric)
                and case when i = v_id then t.type = 'sales' and t.source_type = 'pos_sales_daily_payment' and x.f->>'account' = c.sheet_account and m.moved > 0
                  when t.source_type <> 'manual' then false
                  when t.type = 'income' then x.f->>'account' = c.sheet_account and m.moved > 0
                    and t.source_key ~ ('^sheet-entry:[^:]+:[0-9]{8}:' || v_date || ':income-')
                  when t.type = 'balance_adjustment' then x.f->>'account' = c.sheet_account
                    and t.source_key ~ ('^(sheet-entry:[^:]+:[0-9]{8}:' || v_date || ':balance-|sheet-recon:' || v_date || ':pos-(cash|manual-confirmed):)')
                  when t.type = 'transfer' then c.sheet_account = any(string_to_array(x.f->>'account','>'))
                    and t.source_key ~ ('^sheet-entry:[^:]+:[0-9]{8}:' || v_date || ':custody-')
                  else false end) is not true)
      ),v_facts);
    end if;
$new$ || c_anchor);
end
$patch$;

commit;
