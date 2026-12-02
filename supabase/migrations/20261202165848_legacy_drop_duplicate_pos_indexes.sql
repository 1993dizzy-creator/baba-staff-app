-- BABA-LEGACY-CLEANUP-02C: drop 3 duplicate POS indexes (exact twins of kept indexes).
-- NOT APPLIED. Production apply is a separate step, done by GPT after its review and the Owner's approval.
--
-- Drops ONLY (each is a byte-for-byte catalog twin of the kept index on the same line):
--   public.idx_pos_item_mapping_recipes_mapping_id   twin of  public.pos_item_mapping_recipes_mapping_id_idx
--   public.idx_pos_item_mappings_code                twin of  public.pos_item_mappings_pos_item_code_idx
--   public.idx_pos_sales_receipts_is_modified        twin of  public.pos_sales_receipts_is_modified_idx
-- No CASCADE, no table DDL, no DML. Data, constraints, PK/UNIQUE indexes and every other index stay.
-- The whole file is one transaction with a bounded lock wait: any failed check or lock timeout
-- rolls back all three drops (no partial removal).
--
-- Preflight (aborts the whole migration with LC02C_* on any mismatch):
--   * all 6 indexes exist in schema public on the expected table and key column;
--   * each drop target and its kept twin have identical catalog shape: same table, key count, key
--     columns, operator classes, collations, options, access method (btree), no predicate, no
--     expressions, non-unique;
--   * the kept twin is valid, ready and live (so dropping its twin never loses coverage);
--   * no drop target is primary/unique/exclusion, replica identity, CLUSTER index, constraint
--     backing index, extension member, partition index, or referenced by any other object.
-- Postflight (same transaction): the 3 targets are gone; the 3 kept indexes still exist and are
-- valid/ready/live; each table lost exactly one index; constraints on the 3 tables are unchanged.
--
-- Restore (exact original definitions; run only if needed, outside this migration):
--   CREATE INDEX idx_pos_item_mapping_recipes_mapping_id ON public.pos_item_mapping_recipes USING btree (mapping_id);
--   CREATE INDEX idx_pos_item_mappings_code ON public.pos_item_mappings USING btree (pos_item_code);
--   CREATE INDEX idx_pos_sales_receipts_is_modified ON public.pos_sales_receipts USING btree (is_modified);
-- (docs/sql/legacy-cleanup-02c-duplicate-index-restore.sql holds the guarded version.)
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
declare
  v_pair record;
  v_drop pg_index;
  v_keep pg_index;
  v_drop_am name;
  v_keep_am name;
  v_bad text;
begin
  for v_pair in
    select * from (values
      ('idx_pos_item_mapping_recipes_mapping_id', 'pos_item_mapping_recipes_mapping_id_idx', 'pos_item_mapping_recipes', 'mapping_id'),
      ('idx_pos_item_mappings_code',              'pos_item_mappings_pos_item_code_idx',     'pos_item_mappings',        'pos_item_code'),
      ('idx_pos_sales_receipts_is_modified',      'pos_sales_receipts_is_modified_idx',      'pos_sales_receipts',       'is_modified')
    ) as t(drop_name, keep_name, table_name, column_name)
  loop
    select i.* into v_drop from pg_index i
      join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = v_pair.drop_name and c.relkind = 'i';
    if not found then raise exception 'LC02C_DROP_TARGET_MISSING: %', v_pair.drop_name; end if;

    select i.* into v_keep from pg_index i
      join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = v_pair.keep_name and c.relkind = 'i';
    if not found then raise exception 'LC02C_KEEP_INDEX_MISSING: %', v_pair.keep_name; end if;

    -- Expected table and single key column.
    if v_drop.indrelid <> to_regclass('public.' || v_pair.table_name)
       or v_drop.indnatts <> 1 or v_drop.indnkeyatts <> 1
       or (select a.attname from pg_attribute a
           where a.attrelid = v_drop.indrelid and a.attnum = v_drop.indkey[0]) is distinct from v_pair.column_name::name then
      raise exception 'LC02C_DROP_TARGET_SHAPE_MISMATCH: %', v_pair.drop_name;
    end if;

    -- Kept twin must be catalog-identical and healthy.
    select am.amname into v_drop_am from pg_class c join pg_am am on am.oid = c.relam where c.oid = v_drop.indexrelid;
    select am.amname into v_keep_am from pg_class c join pg_am am on am.oid = c.relam where c.oid = v_keep.indexrelid;
    if v_keep.indrelid <> v_drop.indrelid
       or v_keep.indnatts <> v_drop.indnatts or v_keep.indnkeyatts <> v_drop.indnkeyatts
       or v_keep.indkey::text <> v_drop.indkey::text
       or v_keep.indclass::text <> v_drop.indclass::text
       or v_keep.indcollation::text <> v_drop.indcollation::text
       or v_keep.indoption::text <> v_drop.indoption::text
       or v_keep_am <> 'btree' or v_drop_am <> 'btree'
       or v_keep.indpred is not null or v_drop.indpred is not null
       or v_keep.indexprs is not null or v_drop.indexprs is not null
       or v_keep.indisunique or v_drop.indisunique then
      raise exception 'LC02C_KEEP_DEFINITION_MISMATCH: % vs %', v_pair.keep_name, v_pair.drop_name;
    end if;
    if not (v_keep.indisvalid and v_keep.indisready and v_keep.indislive) then
      raise exception 'LC02C_KEEP_INDEX_NOT_VALID: %', v_pair.keep_name;
    end if;

    -- The drop target must be a plain, unreferenced secondary index.
    v_bad := case
      when v_drop.indisprimary or v_drop.indisexclusion then 'primary_or_exclusion'
      when v_drop.indisreplident then 'replica_identity'
      when v_drop.indisclustered then 'cluster'
      when exists (select 1 from pg_constraint k where k.conindid = v_drop.indexrelid) then 'constraint'
      when exists (select 1 from pg_depend d where d.objid = v_drop.indexrelid and d.classid = 'pg_class'::regclass
                   and d.deptype = 'e') then 'extension_member'
      when exists (select 1 from pg_inherits h where h.inhrelid = v_drop.indexrelid or h.inhparent = v_drop.indexrelid) then 'partition_index'
      when exists (select 1 from pg_depend d where d.refobjid = v_drop.indexrelid and d.refclassid = 'pg_class'::regclass) then 'dependent_object'
      else null end;
    if v_bad is not null then
      raise exception 'LC02C_DROP_TARGET_HAS_DEPENDENCY: % (%)', v_pair.drop_name, v_bad;
    end if;
  end loop;

  -- Snapshot for postflight: index count per table and the exact constraint set.
  perform set_config('baba.lc02c_pre', (
    select json_build_object(
      'idx', (select json_object_agg(t, (select count(*) from pg_index i where i.indrelid = to_regclass('public.' || t)))
              from unnest(array['pos_item_mapping_recipes','pos_item_mappings','pos_sales_receipts']) t),
      'con', (select coalesce(json_agg(conrelid::regclass::text || ':' || conname || ':' || pg_get_constraintdef(oid) order by conrelid::regclass::text, conname), '[]'::json)
              from pg_constraint where conrelid in ('public.pos_item_mapping_recipes'::regclass, 'public.pos_item_mappings'::regclass, 'public.pos_sales_receipts'::regclass))
    )::text), true);
end $$;

drop index public.idx_pos_item_mapping_recipes_mapping_id;
drop index public.idx_pos_item_mappings_code;
drop index public.idx_pos_sales_receipts_is_modified;

do $$
declare
  v_pre json := current_setting('baba.lc02c_pre')::json;
  v_name text;
  v_table text;
begin
  foreach v_name in array array['idx_pos_item_mapping_recipes_mapping_id','idx_pos_item_mappings_code','idx_pos_sales_receipts_is_modified'] loop
    if to_regclass('public.' || v_name) is not null then raise exception 'LC02C_POST_TARGET_STILL_PRESENT: %', v_name; end if;
  end loop;
  foreach v_name in array array['pos_item_mapping_recipes_mapping_id_idx','pos_item_mappings_pos_item_code_idx','pos_sales_receipts_is_modified_idx'] loop
    if not exists (select 1 from pg_index i where i.indexrelid = to_regclass('public.' || v_name)
                   and i.indisvalid and i.indisready and i.indislive) then
      raise exception 'LC02C_POST_KEEP_INDEX_MISSING: %', v_name;
    end if;
  end loop;
  foreach v_table in array array['pos_item_mapping_recipes','pos_item_mappings','pos_sales_receipts'] loop
    if (select count(*) from pg_index i where i.indrelid = to_regclass('public.' || v_table)) <> (v_pre->'idx'->>v_table)::int - 1 then
      raise exception 'LC02C_POST_INDEX_COUNT_MISMATCH: %', v_table;
    end if;
  end loop;
  if (select coalesce(json_agg(conrelid::regclass::text || ':' || conname || ':' || pg_get_constraintdef(oid) order by conrelid::regclass::text, conname), '[]'::json)::text
      from pg_constraint where conrelid in ('public.pos_item_mapping_recipes'::regclass, 'public.pos_item_mappings'::regclass, 'public.pos_sales_receipts'::regclass))
     <> (v_pre->'con')::text then
    raise exception 'LC02C_POST_CONSTRAINTS_CHANGED';
  end if;
end $$;

commit;
