-- BABA-LEGACY-CLEANUP-02C restore (supporting file; run ONLY if the dropped twins must come back,
-- with Owner approval, by the operator that applies production SQL).
-- Recreates the 3 dropped indexes with their exact original production definitions
-- (pg_get_indexdef captured 2026-12-02, PostgreSQL 17.6). Each statement is skipped if an index
-- of that name already exists. Uses CONCURRENTLY, so run each statement on its own, outside an
-- explicit transaction block; on failure drop the INVALID leftover and rerun that statement.
create index concurrently if not exists idx_pos_item_mapping_recipes_mapping_id on public.pos_item_mapping_recipes using btree (mapping_id);
create index concurrently if not exists idx_pos_item_mappings_code on public.pos_item_mappings using btree (pos_item_code);
create index concurrently if not exists idx_pos_sales_receipts_is_modified on public.pos_sales_receipts using btree (is_modified);
-- Verify: docs/sql/legacy-cleanup-02c-duplicate-index-check.sql should again show 6 valid rows.
