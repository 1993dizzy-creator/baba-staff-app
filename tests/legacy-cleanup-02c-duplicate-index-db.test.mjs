// BABA-LEGACY-CLEANUP-02C: the duplicate POS index drop migration, run on a throwaway local PostgreSQL
// (same pinned local-only binaries as the notification tests; no env DB URL, no .env, data dir under .local/).
// Binaries: BABA_RESERVATION_PG_BIN or .local/pg-tools/node_modules/@embedded-postgres/<platform>-<arch>/native/bin
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import pg from 'pg';

const MIGRATION = 'supabase/migrations/20261202165848_legacy_drop_duplicate_pos_indexes.sql';
const RESTORE = 'docs/sql/legacy-cleanup-02c-duplicate-index-restore.sql';
const sql = readFileSync(MIGRATION, 'utf8');
const DROPS = ['idx_pos_item_mapping_recipes_mapping_id', 'idx_pos_item_mappings_code', 'idx_pos_sales_receipts_is_modified'];
const KEEPS = ['pos_item_mapping_recipes_mapping_id_idx', 'pos_item_mappings_pos_item_code_idx', 'pos_sales_receipts_is_modified_idx'];
const TABLES = ['pos_item_mapping_recipes', 'pos_item_mappings', 'pos_sales_receipts'];
const ORIGINAL_DEFS = [
  'CREATE INDEX idx_pos_item_mapping_recipes_mapping_id ON public.pos_item_mapping_recipes USING btree (mapping_id)',
  'CREATE INDEX idx_pos_item_mappings_code ON public.pos_item_mappings USING btree (pos_item_code)',
  'CREATE INDEX idx_pos_sales_receipts_is_modified ON public.pos_sales_receipts USING btree (is_modified)',
];

// Production-shaped subset: the indexed columns with production types/collations, the real PK/UNIQUE/FK
// constraints of these tables, the 6 twin indexes and a few neighbours that must survive.
const FIXTURE = `
create table public.pos_item_mappings (
  id bigserial primary key, pos_item_code text not null, pos_item_name text, inventory_item_id bigint,
  mapping_type text, pos_product_id bigint, is_active boolean default true,
  constraint pos_item_mappings_code_unique unique (pos_item_code));
create table public.pos_item_mapping_recipes (
  id bigserial primary key, mapping_id bigint not null references public.pos_item_mappings(id) on delete cascade,
  inventory_item_id bigint not null, quantity numeric not null default 1,
  constraint pos_item_mapping_recipes_unique_item unique (mapping_id, inventory_item_id));
create table public.pos_sales_receipts (
  id bigserial primary key, source text not null, ref_id text not null, business_date date not null,
  is_modified boolean not null default false, total_amount numeric not null default 0,
  constraint pos_sales_receipts_source_ref_id_unique unique (source, ref_id));
CREATE INDEX idx_pos_item_mapping_recipes_mapping_id ON public.pos_item_mapping_recipes USING btree (mapping_id);
CREATE INDEX pos_item_mapping_recipes_mapping_id_idx ON public.pos_item_mapping_recipes USING btree (mapping_id);
CREATE INDEX idx_pos_item_mapping_recipes_inventory_item_id ON public.pos_item_mapping_recipes USING btree (inventory_item_id);
CREATE INDEX idx_pos_item_mappings_code ON public.pos_item_mappings USING btree (pos_item_code);
CREATE INDEX pos_item_mappings_pos_item_code_idx ON public.pos_item_mappings USING btree (pos_item_code);
CREATE INDEX idx_pos_item_mappings_type ON public.pos_item_mappings USING btree (mapping_type);
CREATE INDEX idx_pos_sales_receipts_is_modified ON public.pos_sales_receipts USING btree (is_modified);
CREATE INDEX pos_sales_receipts_is_modified_idx ON public.pos_sales_receipts USING btree (is_modified);
CREATE INDEX idx_pos_sales_receipts_business_date_modified ON public.pos_sales_receipts USING btree (business_date, is_modified);
insert into public.pos_item_mappings (pos_item_code, pos_item_name, inventory_item_id, mapping_type, pos_product_id)
  select 'P' || g, 'item ' || g, g % 40, case when g % 3 = 0 then 'recipe' else 'direct' end, g from generate_series(1, 400) g;
insert into public.pos_item_mapping_recipes (mapping_id, inventory_item_id, quantity)
  select (g % 400) + 1, g, 1 + g % 3 from generate_series(1, 1200) g;
insert into public.pos_sales_receipts (source, ref_id, business_date, is_modified, total_amount)
  select 'cukcuk', 'R' || g, date '2026-11-01' + (g % 30), g % 17 = 0, g * 1000 from generate_series(1, 3000) g;
analyze;`;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const platform = process.platform === 'win32' ? 'windows' : process.platform;
const bin = path.resolve(process.env.BABA_RESERVATION_PG_BIN || `.local/pg-tools/node_modules/@embedded-postgres/${platform}-${process.arch}/native/bin`);
const exe = file => path.join(bin, file + (process.platform === 'win32' ? '.exe' : ''));
const haveBinaries = existsSync(exe('initdb'));

let cluster;
async function startCluster() {
  const root = path.resolve('.local/legacy-cleanup-02c'); mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, 'pg-'));
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  Object.assign(env, { TEMP: dir, TMP: dir, HOME: dir, USERPROFILE: dir });
  execFileSync(exe('initdb'), ['-D', path.join(dir, 'data'), '--auth=trust', '--username=baba_test', '--locale=C', '--encoding=UTF8'], { env, windowsHide: true, stdio: 'ignore' });
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const child = spawn(exe('postgres'), ['-D', path.join(dir, 'data'), '-h', '127.0.0.1', '-p', String(port)], { env, windowsHide: true, stdio: 'ignore' });
  const config = { host: '127.0.0.1', port, user: 'baba_test', database: 'postgres', connectionTimeoutMillis: 500 };
  let admin;
  for (let i = 0; i < 200 && !admin; i++) {
    const c = new pg.Client(config);
    try { await c.connect(); admin = c; } catch { await c.end().catch(() => {}); await delay(50); }
  }
  if (!admin) throw new Error('local PostgreSQL did not start');
  let n = 0; const open = [];
  return {
    // A fresh database per scenario, loaded with the fixture.
    async db() {
      const name = `lc02c_${++n}`;
      await admin.query(`create database ${name}`);
      const client = new pg.Client({ ...config, database: name }); await client.connect(); open.push(client);
      await client.query(FIXTURE);
      return { client, connect: async () => { const c = new pg.Client({ ...config, database: name }); await c.connect(); open.push(c); return c; } };
    },
    async stop() {
      for (const c of open) await c.end().catch(() => {});
      await admin.end().catch(() => {});
      child.kill();
      await new Promise(resolve => { if (child.exitCode !== null) resolve(); else child.once('exit', resolve); });
      await delay(200);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function state(client) {
  const indexes = (await client.query(`select c.relname, t.relname tbl, i.indisvalid and i.indisready and i.indislive ok, pg_get_indexdef(i.indexrelid) def
    from pg_index i join pg_class c on c.oid=i.indexrelid join pg_class t on t.oid=i.indrelid
    where t.relname = any($1) order by c.relname`, [TABLES])).rows;
  const constraints = (await client.query(`select conrelid::regclass::text tbl, conname, pg_get_constraintdef(oid) def
    from pg_constraint where conrelid::regclass::text = any($1) order by 1, 2`, [TABLES])).rows;
  const data = {};
  for (const t of TABLES) data[t] = (await client.query(`select md5(string_agg(x::text, ',' order by x::text)) h, count(*)::int n from public.${t} x`)).rows[0];
  return { indexes, constraints, data, names: indexes.map(r => r.relname) };
}

// Runs the migration as one simple-query batch (how the file is applied); returns the error, if any.
async function apply(client) {
  try { await client.query(sql); return null; }
  catch (error) { await client.query('rollback').catch(() => {}); return error; }
}

async function expectAbort(client, code, { targetsPresent = true } = {}) {
  const before = await state(client);
  const error = await apply(client);
  assert.ok(error, 'migration must fail');
  assert.match(error.message, code);
  const after = await state(client);
  assert.deepEqual(after, before, 'aborted migration leaves indexes, constraints and data exactly as they were');
  if (targetsPresent) for (const name of DROPS) assert.ok(after.names.includes(name), `${name} not partially dropped`);
}

test('static contract: exactly the 3 targets, no CASCADE, no table DDL or DML, one bounded transaction', () => {
  const body = sql.replace(/--[^\n]*\n/g, '\n');
  assert.match(body, /^\s*begin;/);
  assert.match(body.trimEnd(), /commit;$/);
  assert.match(body, /set local lock_timeout = '5s';/);
  assert.match(body, /set local statement_timeout = '60s';/);
  assert.deepEqual([...body.matchAll(/drop\s+index\s+([\w.]+)/gi)].map(m => m[1]), DROPS.map(n => `public.${n}`));
  assert.doesNotMatch(body, /cascade/i);
  assert.doesNotMatch(body, /concurrently/i, 'CONCURRENTLY cannot run inside the transaction');
  assert.doesNotMatch(body, /\b(create|alter|drop|truncate)\s+table\b/i);
  assert.doesNotMatch(body, /\b(insert\s+into|delete\s+from|update\s+public\.)/i);
  assert.doesNotMatch(body, /\bcreate\s+(unique\s+)?index\b/i);
  for (const keep of KEEPS) assert.doesNotMatch(body, new RegExp(`drop\\s+index[^;]*${keep}`, 'i'));
  // Restore material = the exact production definitions, in the header and in the guarded restore file.
  const restore = readFileSync(RESTORE, 'utf8').toLowerCase();
  for (const def of ORIGINAL_DEFS) {
    assert.ok(sql.includes(`--   ${def};`), `header restore line: ${def}`);
    assert.ok(restore.includes(def.toLowerCase().replace('create index ', 'create index concurrently if not exists ')), `restore file: ${def}`);
  }
});

test('isolated PostgreSQL scenarios', { skip: haveBinaries ? false : `local PostgreSQL binaries not found at ${bin}` }, async t => {
  cluster = await startCluster();
  t.after(() => cluster.stop());

  await t.test('normal: drops exactly the 3 twins, keeps everything else and the query/write contracts', async () => {
    const { client } = await cluster.db();
    const queries = [
      ['select id, inventory_item_id from public.pos_item_mapping_recipes where mapping_id = 77 order by id', 'pos_item_mapping_recipes_mapping_id_idx'],
      ['select id, pos_item_name from public.pos_item_mappings where pos_item_code = $$P123$$', null],
      ['select id, ref_id from public.pos_sales_receipts where is_modified order by id', 'pos_sales_receipts_is_modified_idx'],
    ];
    const results = async () => Promise.all(queries.map(async ([q]) => (await client.query(q)).rows));
    const before = await state(client); const beforeRows = await results();
    assert.equal(await apply(client), null);
    const after = await state(client);
    assert.deepEqual(before.names.filter(n => !after.names.includes(n)), DROPS, 'only the 3 targets disappear');
    assert.deepEqual(after.indexes, before.indexes.filter(r => !DROPS.includes(r.relname)), 'every other index is unchanged and valid');
    for (const keep of KEEPS) assert.equal(after.indexes.find(r => r.relname === keep)?.ok, true, `${keep} valid/ready/live`);
    assert.deepEqual(after.constraints, before.constraints, 'PK/UNIQUE/FK constraints unchanged');
    assert.deepEqual(after.data, before.data, 'table data unchanged');
    assert.deepEqual(await results(), beforeRows, 'lookups return the same rows');
    // The kept twin now serves the lookups (index-only plans forced so the choice is visible).
    await client.query('set enable_seqscan = off; set enable_bitmapscan = off');
    for (const [q, expected] of queries) {
      const plan = JSON.stringify((await client.query(`explain (format json) ${q}`)).rows);
      for (const dropped of DROPS) assert.ok(!plan.includes(dropped), `plan never names ${dropped}`);
      if (expected) assert.ok(plan.includes(expected), `${q} uses ${expected}`);
    }
    await client.query('reset enable_seqscan; reset enable_bitmapscan');
    // Writes keep working and the real uniqueness rules still hold.
    await client.query(`insert into public.pos_item_mappings (pos_item_code) values ('NEW-1')`);
    await assert.rejects(client.query(`insert into public.pos_item_mappings (pos_item_code) values ('NEW-1')`), /pos_item_mappings_code_unique/);
    await assert.rejects(client.query(`insert into public.pos_item_mapping_recipes (mapping_id, inventory_item_id) values (2, 1)`), /pos_item_mapping_recipes_unique_item/);
    await client.query(`update public.pos_sales_receipts set is_modified = true where id = 1`);
    await assert.rejects(client.query(`insert into public.pos_sales_receipts (source, ref_id, business_date) values ('cukcuk', 'R2', current_date)`), /pos_sales_receipts_source_ref_id_unique/);
    await client.query(`delete from public.pos_item_mappings where id = 400`);
    assert.equal((await client.query(`select count(*)::int n from public.pos_item_mapping_recipes where mapping_id = 400`)).rows[0].n, 0, 'FK cascade still works');
    // A second apply aborts cleanly instead of guessing (already applied).
    await expectAbort(client, /LC02C_DROP_TARGET_MISSING: idx_pos_item_mapping_recipes_mapping_id/, { targetsPresent: false });
  });

  await t.test('kept twin missing: whole migration aborts, nothing dropped', async () => {
    const { client } = await cluster.db();
    await client.query('drop index public.pos_sales_receipts_is_modified_idx');
    await expectAbort(client, /LC02C_KEEP_INDEX_MISSING: pos_sales_receipts_is_modified_idx/);
  });

  await t.test('kept twin definition differs (partial / DESC / other column): aborts, nothing dropped', async () => {
    for (const [ddl, code] of [
      ['drop index public.pos_item_mappings_pos_item_code_idx; create index pos_item_mappings_pos_item_code_idx on public.pos_item_mappings (pos_item_code) where is_active', /LC02C_KEEP_DEFINITION_MISMATCH: pos_item_mappings_pos_item_code_idx/],
      ['drop index public.pos_item_mapping_recipes_mapping_id_idx; create index pos_item_mapping_recipes_mapping_id_idx on public.pos_item_mapping_recipes (mapping_id desc)', /LC02C_KEEP_DEFINITION_MISMATCH: pos_item_mapping_recipes_mapping_id_idx/],
      ['drop index public.pos_sales_receipts_is_modified_idx; create index pos_sales_receipts_is_modified_idx on public.pos_sales_receipts (business_date)', /LC02C_KEEP_DEFINITION_MISMATCH: pos_sales_receipts_is_modified_idx/],
      ['drop index public.pos_item_mappings_pos_item_code_idx; create index pos_item_mappings_pos_item_code_idx on public.pos_item_mappings (pos_item_code collate "C")', /LC02C_KEEP_DEFINITION_MISMATCH: pos_item_mappings_pos_item_code_idx/],
    ]) {
      const { client } = await cluster.db();
      await client.query(ddl);
      await expectAbort(client, code);
    }
  });

  await t.test('kept twin invalid: aborts, nothing dropped', async () => {
    const { client } = await cluster.db();
    await client.query(`update pg_index set indisvalid = false where indexrelid = 'public.pos_item_mapping_recipes_mapping_id_idx'::regclass`);
    await expectAbort(client, /LC02C_KEEP_INDEX_NOT_VALID: pos_item_mapping_recipes_mapping_id_idx/);
  });

  await t.test('drop target with a dependency or a different shape: aborts, nothing dropped', async () => {
    let { client } = await cluster.db();
    await client.query('cluster public.pos_sales_receipts using idx_pos_sales_receipts_is_modified');
    await expectAbort(client, /LC02C_DROP_TARGET_HAS_DEPENDENCY: idx_pos_sales_receipts_is_modified \(cluster\)/);
    ({ client } = await cluster.db());
    await client.query('drop index public.idx_pos_item_mappings_code; create index idx_pos_item_mappings_code on public.pos_item_mappings (mapping_type)');
    await expectAbort(client, /LC02C_DROP_TARGET_SHAPE_MISMATCH: idx_pos_item_mappings_code/);
  });

  await t.test('lock wait is bounded and a failure after earlier drops leaves no partial removal', async () => {
    const { client, connect } = await cluster.db();
    const holder = await connect();
    await holder.query('begin; lock table public.pos_sales_receipts in access share mode');
    const before = await state(holder);
    const started = Date.now();
    const error = await apply(client);
    const waited = Date.now() - started;
    await holder.query('rollback');
    assert.ok(error, 'migration must fail while the table is locked');
    assert.equal(error.code, '55P03', 'lock_not_available');
    assert.ok(waited >= 4500 && waited < 20000, `bounded by lock_timeout (waited ${waited}ms)`);
    const after = await state(client);
    assert.deepEqual(after, before, 'the first two drops were rolled back with the third');
    // Once the lock is gone the same file applies normally.
    assert.equal(await apply(client), null);
    assert.deepEqual((await state(client)).names.filter(n => DROPS.includes(n)), []);
  });

  await t.test('restore file recreates the exact original definitions', async () => {
    const { client } = await cluster.db();
    const before = await state(client);
    assert.equal(await apply(client), null);
    for (const stmt of readFileSync(RESTORE, 'utf8').split('\n').filter(l => /^create index/i.test(l))) await client.query(stmt);
    const restored = await state(client);
    assert.deepEqual(restored.indexes, before.indexes, 'all 6 indexes back with identical definitions');
    for (const def of ORIGINAL_DEFS) assert.ok(restored.indexes.some(r => r.def === def), def);
  });
});
