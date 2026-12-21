import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { database } from "./helpers/inventory-ledger-fixture.mjs";
import { nativeInventoryPostgres } from "./helpers/native-postgres-lifecycle.mjs";

const read = name => readFileSync(`supabase/migrations/${name}.sql`, "utf8");
const signature = "ledger_create_correction_v1(bigint,numeric,jsonb,timestamptz,date,text,bigint,bigint)";

test("native PostgreSQL: correction metadata, month protection and atomic candidate resolution",
  { skip: !process.env.QA_POSTGRES_BIN, timeout: 90_000 }, async t => {
    const postgres = await nativeInventoryPostgres({ testContext: t });
    const db = await database(postgres.Database);
    const pos = read("202608210002_add_ledger_pos_sales_sync");
    const month = read("202608210008_add_ledger_month_close_corrections");
    await db.exec(pos.slice(pos.indexOf("  add constraint ledger_transaction_source_sync_metadata"),
      pos.indexOf("create index ledger_transactions_source_synced_at_idx")).replace("  add constraint", "alter table public.ledger_transactions add constraint"));
    await db.exec(month.slice(month.indexOf("create or replace function public.ledger_create_correction_v1"),
      month.indexOf("create or replace function public.ledger_sync_pos_sales_v2")));
    await db.exec(`revoke all on function public.${signature} from public, anon, authenticated;
      grant execute on function public.${signature} to service_role;
      ${month.slice(month.indexOf("alter table public.ledger_candidates drop constraint ledger_candidates_candidate_type_check"),
      month.indexOf("alter table public.ledger_candidates drop constraint ledger_candidates_proposed_amount_check"))}`);

    const one = async (sql, args) => (await db.query(sql, args)).rows[0];
    const original = await one(`insert into ledger_transactions
      (operation_id,type,occurred_at,business_date,recognition_month,amount,category_id,party_id,status,source_type,created_by,confirmed_by)
      values (gen_random_uuid(),'expense','2026-11-08T12:00:00+07:00','2026-11-08','2026-11-01',5000,4,10,'confirmed','manual',2,2)
      returning to_jsonb(ledger_transactions) as snapshot`);
    const originalId = original.snapshot.id;
    await db.exec("insert into ledger_month_closures(month) values ('2026-11-01')");
    const closed = await one("select to_jsonb(c) as snapshot from ledger_month_closures c");
    const newCandidate = async key => (await one(`insert into ledger_candidates
      (candidate_type,source_type,source_key,business_date,proposed_amount,proposed_recognition_month,source_snapshot,source_fingerprint,status)
      values ('source_drift','ledger_source_drift',$1,'2026-12-05',500,'2026-12-01',jsonb_build_object('originalTransactionId',$2::bigint),repeat('a',64),'pending')
      returning id`, [key, originalId])).id;
    const movement = { fundAccountId: 1, signedAmount: -500 };
    const call = async (client = db, { candidate = null, adjustments = [movement], occurredAt = "2026-12-08T12:00:00+07:00",
      recognitionMonth = "2026-12-01", actor = 2 } = {}) => (await client.query(
      "select ledger_create_correction_v1($1,500,$2::jsonb,$3,$4,'fixture correction',$5,$6) as result",
      [originalId, JSON.stringify(adjustments), occurredAt, recognitionMonth, candidate, actor],
    )).rows[0].result;
    const counts = () => one(`select (select count(*) from ledger_transactions)::int as transactions,
      (select count(*) from ledger_movements)::int as movements, (select count(*) from ledger_audit_logs)::int as audits`);

    const before = await counts();
    await assert.rejects(call(), { code: "23514", constraint: "ledger_transaction_source_sync_metadata" });
    assert.deepEqual(await counts(), before);
    await db.exec(read("20261221151826_fix_ledger_correction_source_metadata"));

    const candidate = await newCandidate("fixture-concurrent");
    const workers = await Promise.all([postgres.connect(db.name), postgres.connect(db.name)]);
    for (const worker of workers) await worker.query("set role service_role");
    const results = await Promise.all(workers.map(worker => call(worker, { candidate })));
    assert.deepEqual(results.map(result => result.status).sort(), ["created", "drift_already_resolved"]);
    const { transactionId } = results.find(result => result.status === "created");
    assert.equal((await call(db, { candidate })).status, "drift_already_resolved");
    const correction = await one(`select correction_of_id::int as original, amount::int, economic_effect_sign,
      source_snapshot, source_fingerprint = md5(source_snapshot::text) as fingerprint_ok, source_synced_at is not null as synced
      from ledger_transactions where id=$1`, [transactionId]);
    assert.deepEqual(correction, {
      original: originalId, amount: 500, economic_effect_sign: 1, fingerprint_ok: true, synced: true,
      source_snapshot: { originalTransactionId: originalId, closedMonth: "2026-11-01", economicDelta: 500, movementAdjustments: [movement] },
    });
    assert.deepEqual(await one("select status,resolved_transaction_id::int from ledger_candidates where id=$1", [candidate]),
      { status: "confirmed", resolved_transaction_id: transactionId });
    assert.deepEqual(await one("select fund_account_id::int,amount::int from ledger_movements where transaction_id=$1", [transactionId]),
      { fund_account_id: 1, amount: -500 });
    assert.deepEqual(await one("select action,actor_user_id::int from ledger_audit_logs where entity_id=$1", [transactionId]),
      { action: "correction_created", actor_user_id: 2 });
    const after = await counts();
    for (const field of Object.keys(before)) assert.equal(after[field] - before[field], 1, field);

    const rollback = await newCandidate("fixture-rollback");
    await assert.rejects(call(db, { candidate: rollback, adjustments: [movement, { fundAccountId: 999, signedAmount: -1 }] }),
      /INVALID_MOVEMENT_ADJUSTMENT/);
    await db.exec(`create function fixture_reject_audit() returns trigger language plpgsql as $$
      begin raise exception 'FIXTURE_AUDIT_FAILURE'; end $$;
      create trigger fixture_reject_audit before insert on ledger_audit_logs
      for each row execute function fixture_reject_audit()`);
    await assert.rejects(call(db, { candidate: rollback }), /FIXTURE_AUDIT_FAILURE/);
    await db.exec("drop trigger fixture_reject_audit on ledger_audit_logs; drop function fixture_reject_audit()");
    assert.deepEqual(await one("select status,resolved_transaction_id from ledger_candidates where id=$1", [rollback]),
      { status: "pending", resolved_transaction_id: null });
    assert.equal((await call(workers[0], { actor: 1 })).status, "forbidden");
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      try { await assert.rejects(call(), { code: "42501" }); } finally { await db.exec("reset role"); }
    }
    await assert.rejects(call(db, { occurredAt: "2026-11-30T12:00:00+07:00" }), /LEDGER_MONTH_CLOSED/);
    await assert.rejects(call(db, { recognitionMonth: "2026-11-01" }), /LEDGER_MONTH_CLOSED/);
    assert.deepEqual(await counts(), after);
    assert.deepEqual(await one("select to_jsonb(t) as snapshot from ledger_transactions t where id=$1", [originalId]), original);
    assert.deepEqual(await one("select to_jsonb(c) as snapshot from ledger_month_closures c"), closed);

    assert.equal((await call(workers[0])).status, "created");
  });
