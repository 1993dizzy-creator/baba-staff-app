-- BABA-DB-PERF-08-A: keep the product match, exact timestamp fallback and
-- registered writer bodies. Reduce the paid-line work before the receipt join.
begin;
set local lock_timeout = '5s';

do $migration$
declare
  v_oid oid := 'public.calculate_inventory_keg_sales(bigint,timestamptz,timestamptz)'::regprocedure;
  v_definition text := replace(pg_get_functiondef(v_oid),chr(13),'');
  v_custom text := 'and not public.is_custom_receipt_inventory_line(to_jsonb(line))';
  v_paid text := 'and receipt.payment_status = 3';
begin
  if length(v_definition) - length(replace(v_definition,v_custom,'')) <> length(v_custom)
    or length(v_definition) - length(replace(v_definition,v_paid,'')) <> length(v_paid)
    or strpos(v_definition,'line.ref_date::timestamp with time zone,') = 0 then
    raise exception 'KEG_SALES_TIMEOUT_BASELINE_MISMATCH';
  end if;

  -- These necessary conditions are exactly the typed counterparts of the
  -- existing CUSTOM classifier. Its full decision still runs for candidates.
  v_definition := replace(v_definition,v_custom,$custom$and case
        when line.ref_detail_type = 3 and line.inventory_item_type = 9
          and nullif(btrim(line.item_id), '') is null
          and nullif(btrim(line.item_code), '') is null
        then not public.is_custom_receipt_inventory_line(to_jsonb(line))
        else true
      end$custom$);

  -- A present line time always wins. Reject known out-of-range lines early;
  -- keep the original six-way COALESCE predicate for the same authoritative check.
  v_definition := replace(v_definition,v_paid,$paid$and receipt.payment_status = 3
      and (line.ref_date is null or (
        line.ref_date::timestamp with time zone >= p_started_at
        and line.ref_date::timestamp with time zone < p_ended_at
      ))$paid$);
  execute v_definition;
end
$migration$;

commit;
