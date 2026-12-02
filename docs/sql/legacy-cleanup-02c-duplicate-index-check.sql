-- BABA-LEGACY-CLEANUP-02C read-only check (supporting file; the formal change is
-- supabase/migrations/20261202165848_legacy_drop_duplicate_pos_indexes.sql).
-- Run before apply (expect 6 rows: 3 drop + 3 keep, all valid, 0 dependents/constraints, same key/opclass per pair)
-- and after apply (expect only the 3 keep rows, still valid). SELECT only.
select c.relname as index_name,
       t.relname as table_name,
       case when c.relname like 'idx_%' then 'drop' else 'keep' end as role,
       i.indisvalid, i.indisready, i.indislive,
       i.indisunique, i.indisprimary, i.indisreplident, i.indisclustered,
       i.indkey::text, i.indclass::text, i.indcollation::text, i.indoption::text,
       i.indpred is null as no_predicate, i.indexprs is null as no_expressions,
       am.amname,
       (select count(*) from pg_constraint k where k.conindid = i.indexrelid) as backing_constraints,
       (select count(*) from pg_depend d where d.refobjid = i.indexrelid and d.refclassid = 'pg_class'::regclass) as dependents,
       pg_get_indexdef(i.indexrelid) as definition,
       pg_size_pretty(pg_relation_size(i.indexrelid)) as size,
       s.idx_scan
from pg_index i
join pg_class c on c.oid = i.indexrelid
join pg_class t on t.oid = i.indrelid
join pg_namespace n on n.oid = c.relnamespace
join pg_am am on am.oid = c.relam
left join pg_stat_user_indexes s on s.indexrelid = i.indexrelid
where n.nspname = 'public'
  and c.relname in ('idx_pos_item_mapping_recipes_mapping_id', 'pos_item_mapping_recipes_mapping_id_idx',
                    'idx_pos_item_mappings_code', 'pos_item_mappings_pos_item_code_idx',
                    'idx_pos_sales_receipts_is_modified', 'pos_sales_receipts_is_modified_idx')
order by t.relname, role, c.relname;
