import * as customReceiptLine from '../lib/sales/custom-receipt-line.ts';
import * as vatObservation from '../lib/pos/cukcuk/product-vat-observation.ts';
﻿import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as snapshots from '../lib/pos/cukcuk/payment-snapshot.ts';
import * as completeness from '../lib/pos/cukcuk/sales-sync-completeness.ts';
import * as inventoryChange from '../lib/pos/cukcuk/sales-receipt-inventory-change.ts';
import * as syncCompare from '../lib/pos/cukcuk/sales-receipt-sync-compare.ts';
import * as sources from '../lib/ledger/pos-sales-source.ts';
import * as businessTime from '../lib/common/business-time.ts';
import * as adapterCore from '../lib/store-settings/business-time-adapter-core.ts';
import { runManualCloseWorkflow, runPosFinalWorkflow } from '../lib/sales/pos-business-day-final-workflow.ts';
import { salesCloseText } from '../lib/text/sales-close.ts';

function load(path, dependencies) {
  const testModule = { exports: {} };
  const code = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('require', 'module', 'exports', code)(name => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, testModule, testModule.exports);
  return testModule.exports;
}

const payment = (amount, name = 'khac', type = 9) => ({ Amount: amount, PaymentName: name, PaymentType: type });
const invoice = (ref, amount = 1_000_000, status = 3, payments = [payment(amount)]) => ({
  RefID: ref, RefNo: ref, RefDate: '2026-10-06T18:00:00+07:00', PaymentStatus: status, FinalAmount: amount,
  ...(payments === null ? {} : { SAInvoicePayments: payments }),
});

// All network and database operations are replaced with local in-memory mocks.
// Execute the real sync POST, real savePayments, paginated source loader, refresh
// gate and both close workflows rather than duplicating completeness formulas.
async function harness(invoices, options, work) {
  const { businessDate = '2026-10-06', storedReceipts = [], storedPayments = [], limit = 100, detailFailure = false,
    detailMismatch = false, countUnavailable = false, truncateSourcePages = false, normalizedCanceledRefs = [] } = options;
  const receipts = new Map(storedReceipts.map(row => [row.ref_id, { ...row }]));
  let payments = storedPayments.map(row => ({ ...row }));
  let nextReceiptId = Math.max(0, ...storedReceipts.map(row => row.id)) + 1;
  let nextPaymentId = Math.max(0, ...payments.map(row => row.id)) + 1;
  let run = null;
  let nextRunId = 1;
  const warnings = [], reconciliationSnapshots = [], pages = [], rejectedEvidence = [];
  const cutoffAt = new Date(Date.parse(businessDate + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10) + 'T03:00:00+07:00';
  const now = new Date(Date.parse(cutoffAt) + 10 * 60000);
  const supabase = {
    from(table) {
      let operation = 'select', values;
      const filters = {};
      const query = {
        insert(data) { operation = 'insert'; values = data; return query; },
        update(data) { operation = 'update'; values = data; return query; },
        select() { return query; }, eq(key, value) { filters[key] = value; return query; },
        in(key, value) { filters[key] = value; return query; },
        gte(key, value) { filters.from = [key, value]; return query; },
        lte(key, value) { filters.to = [key, value]; return query; }, order() { return query; }, limit() { return query; },
        async single() {
          assert.equal(table, 'pos_sales_sync_runs'); assert.equal(operation, 'insert');
          run = { ...values, id: nextRunId++, error_message: null, started_at: new Date(Date.parse(cutoffAt) + 60000).toISOString() };
          return { data: { id: run.id }, error: null };
        },
        async maybeSingle() { assert.equal(table, 'pos_sales_sync_runs'); return { data: run, error: null }; },
        async range(from, to) {
          assert.ok(['pos_sales_receipts', 'pos_sales_receipt_payments'].includes(table));
          pages.push({ table, from, to });
          const rows = (table === 'pos_sales_receipts' ? [...receipts.values()] : payments)
            .filter(row => row.business_date >= filters.from[1] && row.business_date <= filters.to[1]).sort((a, b) => a.id - b.id);
          return { data: rows.slice(from, truncateSourcePages ? from + 1 : to + 1), count: countUnavailable ? null : rows.length, error: null };
        },
        then(resolve, reject) {
          if (options.realReceiptWriter && table === 'pos_sales_receipts') {
            if (operation === 'select') {
              const data = filters.ref_id.map(id => receipts.get(id)).filter(Boolean);
              return Promise.resolve({data}).then(resolve,reject);
            }
            assert.equal(operation,'insert','paging repeats must leave the existing receipt unchanged');
            const data = values.map(row => {
              const id = nextReceiptId++;
              receipts.set(row.ref_id,{...row,id,revision:1});
              return {id,ref_id:row.ref_id};
            });
            return Promise.resolve({data}).then(resolve,reject);
          }
          assert.equal(table, 'pos_sales_sync_runs'); assert.equal(operation, 'update');
          Object.assign(run, values, { finished_at: new Date(Date.parse(cutoffAt) + 2 * 60000).toISOString() });
          return Promise.resolve({ error: null }).then(resolve, reject);
        },
      };
      return query;
    },
    rpc(name, args) {
      if (name === 'sales_work_record_collection_rejection_v1') return {
        async abortSignal(signal) {
          assert.equal(signal.aborted,false);
          rejectedEvidence.push({ status:run.status, args });
          return { error:{ code:'PGRST202' } };
        },
      };
      assert.equal(name, 'reconcile_sales_receipt_payments_v1');
      const { p_snapshots } = args;
      const rpcError=options.rpcErrorFor?.(p_snapshots) ?? options.rpcError;
      if (rpcError) return Promise.resolve({ data: null, error: rpcError });
      reconciliationSnapshots.push(structuredClone(p_snapshots));
      let createdCount = 0, deletedCount = 0;
      for (const snapshot of p_snapshots) {
        deletedCount += payments.filter(row => row.receipt_ref_id === snapshot.receiptRefId).length;
        payments = payments.filter(row => row.receipt_ref_id !== snapshot.receiptRefId);
        for (const row of snapshot.payments) { payments.push({ ...row, id: nextPaymentId++ }); createdCount++; }
      }
      return Promise.resolve({ data: { createdCount, updatedCount: 0, deletedCount }, error: null });
    },
  };
  const serverDependency = { '@/lib/supabase/server': { supabaseServer: supabase } };
  const receiptSync = load('lib/pos/cukcuk/sales-receipt-sync.ts', {
    '@/lib/pos/cukcuk/product-vat-observation': vatObservation,
    ...serverDependency, '@/lib/pos/cukcuk/payment-snapshot': snapshots,
    '@/lib/sales/custom-receipt-line': customReceiptLine, '@/lib/pos/cukcuk/sales-receipt-inventory-change': inventoryChange, '@/lib/pos/cukcuk/sales-receipt-sync-compare': syncCompare,
  });
  const sourceApi = load('lib/ledger/pos-sales.ts', {
    ...serverDependency, 'server-only': {}, './pos-sales-source': sources,
  });
  const route = load('app/api/pos/cukcuk/sainvoices/sync-to-sales/route.ts', {
    ...serverDependency, 'next/server': { NextResponse: Response },
    '@/lib/pos/cukcuk/auth': { loginCukcuk: async () => ({ accessToken: 'test-token', companyCode: 'test-company' }) },
    '@/lib/pos/api-guard': { requirePosAdminSecret: () => null }, '@/lib/common/business-time': businessTime,
    '@/lib/store-settings/business-time-adapter-core': adapterCore,
    '@/lib/store-settings/business-time-adapter': {
      loadBusinessTimeSnapshotsForDates: async () => new Map([[businessDate, adapterCore.createFallbackBusinessTimeSnapshot(businessDate)]]),
    },
    '@/lib/pos/cukcuk/sales-sync-completeness': completeness, '@/lib/ledger/pos-sales': sourceApi,
    '@/lib/reservations/pos-reconciliation-server': { reservationPosEnabled: () => options.reservation === true },
    '@/lib/pos/cukcuk/sales-receipt-sync': {
      ...receiptSync,
      buildReceiptRow(params) {
        const row = receiptSync.buildReceiptRow(params);
        return normalizedCanceledRefs.includes(row.ref_id) ? { ...row, is_canceled: true } : row;
      },
      async saveReceipts(rows, saveOptions) {
        if (options.realReceiptWriter) return receiptSync.saveReceipts(rows,saveOptions);
        const receiptIdMap = new Map();
        for (const row of rows) {
          const id = receipts.get(row.ref_id)?.id ?? nextReceiptId++;
          receipts.set(row.ref_id, { ...row, id, revision: 1 }); receiptIdMap.set(row.ref_id, id);
        }
        return { receiptIdMap, createdCount: rows.length, updatedCount: 0, statusChangedCount: 0,
          changedReceiptIds: [...receiptIdMap.values()].filter(id => !options.retainedReceiptIds?.includes(id)),
          autoEligibleReceiptIds: [], timing: {} };
      },
      saveLines: async () => ({ createdCount: 0, updatedCount: 0, staleExcludedCount: 0, statusChangedCount: 0, inventoryChangedReceiptIds: [], timing: {} }),
      markReceiptsInventoryDeductionEligible: async () => {},
    },
  });
  const refresh = load('lib/sales/pos-business-day-refresh.ts', { ...serverDependency, 'server-only': {} });
  const originalFetch = globalThis.fetch, originalWarn = console.warn, originalLog = console.log, originalError = console.error;
  const previousSecret = process.env.POS_ADMIN_SECRET;
  process.env.POS_ADMIN_SECRET = 'local-test-secret';
  console.warn = (...args) => warnings.push(args); console.log = () => {}; console.error = () => {};
  const pagingWithDetailBodies = [], detailCalls = [];
  const previousPagingWithDetail = process.env.POS_CUKCUK_PAGING_WITH_DETAIL;
  if (options.pagingWithDetail) process.env.POS_CUKCUK_PAGING_WITH_DETAIL = 'enabled';
  else delete process.env.POS_CUKCUK_PAGING_WITH_DETAIL;
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/sync-to-sales')) return route.POST(new Request(url, init));
    if (path.endsWith('/paging-with-detail')) {
      assert.ok(options.pagingWithDetail, 'paging-with-detail must stay off unless enabled');
      const body = JSON.parse(init.body); pagingWithDetailBodies.push(body);
      const reply = options.pagingWithDetail(body);
      return reply instanceof Response ? reply : Response.json(reply);
    }
    if (!path.endsWith('/paging')) detailCalls.push(path);
    if (path.endsWith('/paging')) return Response.json({ Success: true, Data: invoices });
    if (detailFailure) return Response.json({ Success: false }, { status: 500 });
    const detail = invoices.find(row => row.RefID === decodeURIComponent(path.split('/').at(-1)));
    assert.ok(detail, 'Unexpected network request');
    return Response.json({ Success: true, Data: detailMismatch ? { ...detail, RefID: 'wrong-ref' } : detail });
  };
  const sync = () => route.POST(new Request('https://local.test/api/pos/cukcuk/sainvoices/sync-to-sales', {
    method: 'POST', body: JSON.stringify({ businessDate, force: true, limit }),
  }));
  const manual = () => runManualCloseWorkflow({ role: 'owner', reclose: false }, {
    eligible: async () => true,
    refresh: () => refresh.forceRefreshPosBusinessDay('https://local.test', businessDate),
    close: async runId => { assert.equal(runId, run.id); return { status: 'closed', source: await sourceApi.loadPosBusinessDaySource(businessDate) }; },
  });
  const final = () => runPosFinalWorkflow({ date: businessDate, cutoffAt, now }, {
    now: () => now, claim: async () => 'test-lease', release: async () => {}, latest: async () => run,
    refresh: () => refresh.forceRefreshPosBusinessDay('https://local.test', businessDate),
    source: () => sourceApi.loadPosBusinessDaySource(businessDate),
    finalize: async (token, finalRun, source, failure) => ({ status: failure ?? 'verified_unchanged', source, run: finalRun }),
  });
  try {
    await work({ sync, manual, final, getRun: () => run, source: () => sourceApi.loadPosBusinessDaySource(businessDate),
      receipts, getPayments: () => payments, warnings, reconciliationSnapshots, rejectedEvidence, pages, pagingWithDetailBodies, detailCalls });
  } finally {
    globalThis.fetch = originalFetch; console.warn = originalWarn; console.log = originalLog; console.error = originalError;
    if (previousPagingWithDetail === undefined) delete process.env.POS_CUKCUK_PAGING_WITH_DETAIL;
    else process.env.POS_CUKCUK_PAGING_WITH_DETAIL = previousPagingWithDetail;
    if (previousSecret === undefined) delete process.env.POS_ADMIN_SECRET; else process.env.POS_ADMIN_SECRET = previousSecret;
  }
}

test('reservation completion observes only a complete enabled sales run and excludes customer data', async () => {
  const paid = { ...invoice('paid'), OrderId:'ORDER-A', TableName:'BAR1', CustomerName:'private fixture customer' };
  const unpaid = { ...invoice('pending',500_000,2,null), OrderId:'ORDER-B' };
  const retained = { ...invoice('retained'), OrderId:'ORDER-C', TableName:'BAR2' };
  for (const options of [{ reservation:true, retainedReceiptIds:[3] }, {}, { reservation:true, countUnavailable:true }]) {
    await harness([paid, unpaid, retained], options, async h => {
      assert.equal((await h.sync()).status,200);
      const run = h.getRun();
      const bundle = run.request_params.reservationReceiptObservations;
      if (!options.reservation || options.countUnavailable) {
        assert.equal(bundle,undefined);
        if (options.countUnavailable) assert.equal(run.source_complete,false);
        return;
      }
      assert.equal(run.source_complete,true);
      assert.deepEqual(bundle,[
        {id:1,ref_id:'paid',ref_date:paid.RefDate,final_amount:1_000_000,order_id:'order-a',table_name:'BAR1',written_by_run:true},
        {id:3,ref_id:'retained',ref_date:retained.RefDate,final_amount:1_000_000,order_id:'order-c',table_name:'BAR2',written_by_run:false},
      ]);
      assert.ok(run.request_params.reservationReceiptObservedAt);
      assert.doesNotMatch(JSON.stringify(run.request_params),/private fixture customer/);
    });
  }
});

for (const status of [null, 0, 1, 2, 4, 5]) test(`A: status ${status} without a snapshot does not block either close workflow`, async () => {
  await harness([invoice('paid'), invoice('non-sale', 500_000, status, null)], {}, async h => {
    const data = await (await h.sync()).json();
    assert.equal(data.result.paymentSnapshotUnavailableCount, 0); assert.equal(h.getRun().source_complete, true);
    assert.ok(!h.warnings.some(([code]) => code === '[SALES_SYNC_PAYMENT_SNAPSHOT_UNAVAILABLE]'));
    assert.equal(h.receipts.size, 2); assert.equal((await h.manual()).status, 'closed');
    assert.equal((await h.final()).status, 'verified_unchanged');
  });
});

test('B: paid missing snapshot remains incomplete even when old stored payments reconcile', async () => {
  await harness([invoice('paid', 1_000_000, 3, null)], {
    storedReceipts: [{ id: 1, ref_id: 'paid' }], storedPayments: [{ id: 1, receipt_id: 1, receipt_ref_id: 'paid', business_date: '2026-10-06', payment_type: 9, payment_name: 'khac', card_name: null, amount: 1_000_000 }],
  }, async h => {
    const data = await (await h.sync()).json();
    assert.equal(data.result.paymentSnapshotUnavailableCount, 1); assert.equal(h.getRun().source_complete, false);
    assert.equal(h.reconciliationSnapshots.length, 0); assert.equal(h.getPayments().length, 1);
    await assert.rejects(h.manual(), /POS_CLOSE_SOURCE_INVALID/); assert.equal((await h.final()).status, 'source_invalid');
  });
});

for (const [name, rows, error] of [
  ['C: amount mismatch', [payment(900_000)], /RECONCILIATION_MISMATCH/],
  ['unknown payment bucket', [payment(1_000_000, 'unrecognized', null)], /BUCKET_ALLOCATION_MISMATCH/],
  ['paid empty snapshot', [], /RECONCILIATION_MISMATCH/],
]) test(`${name} still invalidates source and blocks both workflows`, async () => {
  await harness([invoice('paid', 1_000_000, 3, rows)], {}, async h => {
    await h.sync(); assert.equal(h.getRun().source_complete, false); await assert.rejects(h.source(), error);
    await assert.rejects(h.manual(), /POS_CLOSE_SOURCE_INVALID/); assert.equal((await h.final()).status, 'source_invalid');
  });
});

test('D: two canceled CUKCUK receipts plus manual other payment count once with exact October 6 buckets', async () => {
  const date = '2026-10-06', amount = 2_325_600;
  const cancelled = [invoice('2601006748', amount, 4, null), invoice('2601006750', amount, 4, null)];
  const normal = [invoice('cash', 7_465_700, 3, [payment(7_465_700, 'ti\u1ec1n m\u1eb7t', 1)]),
    invoice('transfer', 9_552_600, 3, [payment(9_552_600, 'chuy\u1ec3n kho\u1ea3n', 1)]),
    invoice('card', 4_294_200, 3, [payment(4_294_200, 'Visa', 2)]), invoice('other', 280_000)];
  await harness([...cancelled, ...normal], {
    storedReceipts: [{ id: 100, ref_id: 'manual', ref_no: 'M-261006-003', source: 'manual', business_date: date, ref_date: null, payment_status: 3, is_canceled: false, final_amount: amount, revision: 1, updated_at: null }],
    storedPayments: [{ id: 100, receipt_id: 100, receipt_ref_id: 'manual', business_date: date, payment_type: 9, payment_name: 'khac', card_name: null, amount }],
  }, async h => {
    await h.sync(); assert.equal(h.getRun().source_complete, true); assert.equal(h.receipts.size, 7);
    const source = await h.source();
    assert.equal(source.receiptCount, 5); assert.equal(source.receiptTotal, 23_918_100); assert.equal(source.paymentTotal, 23_918_100);
    assert.deepEqual(source.sourceSnapshot.totalsByBucket, { cash: 7_465_700, transfer: 9_552_600, card: 4_294_200, other: 2_605_600 });
    assert.ok(source.sourceSnapshot.receipts.some(row => row.refNo === 'M-261006-003'));
    assert.ok(!source.sourceSnapshot.receipts.some(row => row.refNo === '2601006748' || row.refNo === '2601006750'));
    assert.equal(h.getPayments().filter(row => row.receipt_ref_id === 'manual').length, 1);
    assert.equal((await h.manual()).source.receiptTotal, source.receiptTotal);
    assert.equal((await h.final()).source.other, 2_605_600);
    assert.ok(h.pages.some(page => page.table === 'pos_sales_receipts'));
    assert.ok(h.pages.some(page => page.table === 'pos_sales_receipt_payments'));
  });
});

test('save set retains canceled empty and non-paid available snapshots; missing snapshots preserve old rows', async () => {
  const storedReceipts = [{ id: 1, ref_id: 'canceled-empty' }, { id: 2, ref_id: 'canceled-missing' }];
  const storedPayments = storedReceipts.map(row => ({ id: row.id, receipt_id: row.id, receipt_ref_id: row.ref_id,
    business_date: '2026-10-06', payment_type: 9, payment_name: 'khac', card_name: null, amount: 999 }));
  await harness([invoice('paid'), invoice('canceled-empty', 999, 4, []), invoice('canceled-missing', 999, 4, null), invoice('unpaid-present', 999, 2)],
    { storedReceipts, storedPayments }, async h => {
      await h.sync(); assert.equal(h.getRun().source_complete, true);
      assert.deepEqual(h.reconciliationSnapshots[0].map(row => [row.receiptRefId, row.payments.length]), [['paid', 1], ['canceled-empty', 0], ['unpaid-present', 1]]);
      assert.ok(!h.getPayments().some(row => row.receipt_ref_id === 'canceled-empty'));
      assert.equal(h.getPayments().filter(row => row.receipt_ref_id === 'canceled-missing').length, 1);
      assert.equal((await h.source()).receiptTotal, 1_000_000);
    });
});

for (const day of ['01', '02', '03', '04', '05']) test(`E: normal October ${day} remains complete and closeable`, async () => {
  const date = '2026-10-' + day;
  await harness([{ ...invoice('paid'), RefDate: date + 'T18:00:00+07:00' }], { businessDate: date }, async h => {
    await h.sync(); assert.equal(h.getRun().source_complete, true); assert.equal((await h.manual()).status, 'closed');
    assert.equal((await h.final()).status, 'verified_unchanged'); assert.equal((await h.source()).receiptTotal, 1_000_000);
  });
});

for (const [name, options] of [ ['limit reached', { limit: 100 }], ['detail failure', { detailFailure: true }],
  ['detail mismatch', { detailMismatch: true }], ['missing source count', { countUnavailable: true }] ]) {
  test(`${name} still blocks closing even when canceled receipts do not require payments`, async () => {
    const invoices = name === 'limit reached' ? Array.from({ length: 100 }, (_, index) => invoice('canceled-' + index, 100, 4, null)) : [invoice('canceled', 100, 4, null)];
    await harness(invoices, options, async h => {
      await h.sync(); assert.equal(h.getRun().source_complete, false); await assert.rejects(h.manual(), /POS_CLOSE_SOURCE_INVALID|POS_CLOSE_SYNC_FAILED/);
      assert.ok(['source_invalid', 'sync_failed'].includes((await h.final()).status));
    });
  });
}

test('paid but explicitly canceled normalized receipt is outside the mandatory payment set', async () => {
  await harness([invoice('paid'), invoice('canceled-paid', 500_000, 3, null)], { normalizedCanceledRefs: ['canceled-paid'] }, async h => {
    const data = await (await h.sync()).json();
    assert.equal(data.result.paymentSnapshotUnavailableCount, 0);
    assert.equal(h.getRun().source_complete, true);
    assert.equal(h.receipts.get('canceled-paid').is_canceled, true);
    assert.equal((await h.source()).receiptTotal, 1_000_000);
    assert.equal((await h.manual()).status, 'closed');
    assert.equal((await h.final()).status, 'verified_unchanged');
  });
});

for (const truncateSourcePages of [false, true]) test('counted source pagination remains strict: truncate=' + truncateSourcePages, async () => {
  const storedReceipts = Array.from({ length: 501 }, (_, index) => ({ id: index + 1, ref_id: 'old-' + index,
    business_date: '2026-10-06', payment_status: 4, is_canceled: true }));
  await harness([invoice('paid')], { storedReceipts, truncateSourcePages }, async h => {
    await h.sync();
    assert.equal(h.getRun().source_complete, !truncateSourcePages);
    assert.ok(h.pages.some(page => page.table === 'pos_sales_receipts' && page.from === 500));
    if (truncateSourcePages) await assert.rejects(h.manual(), /POS_CLOSE_SOURCE_INVALID/);
    else assert.equal((await h.manual()).source.receiptTotal, 1_000_000);
  });
});

test('source-invalid translations describe validation failures including incomplete sync without implying a confirmation button', () => {
  assert.match(salesCloseText.ko.sourceInvalid, /POS 원천 데이터 검증/);
  assert.match(salesCloseText.ko.sourceInvalid, /동기화 누락/);
  assert.match(salesCloseText.vi.sourceInvalid, /dữ liệu nguồn POS/);
  assert.match(salesCloseText.vi.sourceInvalid, /đồng bộ POS/);
});

test('RPC errors keep sync failed and persist only whitelisted diagnostics with the execution ID', async () => {
  const diagnostic={businessDate:'2026-10-06',receiptRefId:'receipt-1',receiptNo:'2601006921',failureType:'payment_unique_conflict',identityEvent:'id_changed_or_new',uniqueConflict:true,customerName:'PRIVATE CUSTOMER'};
  await harness([invoice('paid')], {rpcError:{code:'23505',message:'PRIVATE CUSTOMER',details:JSON.stringify(diagnostic)}}, async h => {
    const response=await h.sync();assert.equal(response.status,500);const data=await response.json();
    assert.equal(h.getRun().status,'failed');assert.equal(h.getRun().source_complete,false);
    assert.ok(data.error.includes('payment_unique_conflict'));assert.ok(data.error.includes('id_changed_or_new'));
    assert.ok(data.error.includes('"syncRunId":1'));assert.ok(!data.error.includes('PRIVATE'));
    assert.equal(h.getRun().error_message,data.error);
  });
});
test('legacy PostgreSQL failing-row DETAIL never leaks into server errors', async () => {
  await harness([invoice('paid')], {rpcError:{code:'23505',message:'PRIVATE CUSTOMER',details:'Failing row contains PRIVATE PHONE'}}, async h => {
    const response=await h.sync();const data=await response.json();assert.equal(response.status,500);
    assert.ok(data.error.includes('payment_unique_conflict'));assert.ok(!data.error.includes('PRIVATE'));
  });
});

test('paid source rejection makes a bounded optional witness call before marking the run failed', async () => {
  const mismatch = {rpcError:{code:'22023',details:JSON.stringify({
    receiptRefId:'paid',failureType:'payment_snapshot_amount_mismatch',
  })}};
  await harness([invoice('paid',100,3,[payment(80)])],mismatch,async h=>{
    const response=await h.sync();
    assert.equal(response.status,500);
    assert.equal(h.getRun().status,'failed');
    assert.equal(h.getRun().source_complete,false);
    assert.ok((await response.json()).error.includes('payment_snapshot_amount_mismatch'));
    assert.equal(h.rejectedEvidence.length,1);
    const [{status,args}]=h.rejectedEvidence;
    assert.equal(status,'running');
    assert.equal(args.p_run,1);
    assert.equal(args.p_ref,'paid');
    assert.deepEqual(args.p_rows.map(p=>p.amount),[80]);
  });
  await harness([invoice('paid',100,3,[payment(80)]),invoice('missing',100,3,null)],mismatch,async h=>{
    assert.equal((await h.sync()).status,500);
    assert.deepEqual(h.rejectedEvidence,[]);
  });
});

test('malformed detail payments preserve old rows and report partial incomplete source', async () => {
  await harness([invoice('paid',1_000_000,3,[null])], {
    storedReceipts:[{id:1,ref_id:'paid'}],storedPayments:[{id:1,receipt_id:1,receipt_ref_id:'paid',business_date:'2026-10-06',payment_type:9,payment_name:'khac',card_name:null,amount:1_000_000}],
  }, async h => {
    const data=await (await h.sync()).json();assert.equal(data.result.partial,true);assert.equal(data.result.paymentSnapshotUnavailableCount,1);
    assert.equal(h.getRun().source_complete,false);assert.equal(h.reconciliationSnapshots.length,0);assert.equal(h.getPayments().length,1);
    assert.ok(h.warnings.some(([code,detail])=>code==='[SALES_SYNC_PAYMENT_SNAPSHOT_UNAVAILABLE]'&&detail.syncRunId===1&&detail.businessDate==='2026-10-06'));
    await assert.rejects(h.manual(),/POS_CLOSE_SOURCE_INVALID/);
  });
});

// ---------------------------------------------------------------------------
// paging-with-detail collection (POS_CUKCUK_PAGING_WITH_DETAIL=enabled, default off)
// ---------------------------------------------------------------------------
const withLines = row => ({ ...row, BranchId: 'c39228ba-a452-4cf9-bf34-424ffb151fb8', SAInvoiceDetails: [] });

test('paging route passes retained header evidence through the real receipt and payment writers', async()=>{
  let total=100;
  const source=()=>withLines(invoice('retained',100,3,[
    {...payment(total,'Tiền mặt',1),SAInvoicePaymentID:'provider-payment'},
  ]));
  await harness([],{
    realReceiptWriter:true,
    pagingWithDetail:body=>pagesOf([source()])(body),
    rpcErrorFor:body=>body[0].payments[0].amount===80?{code:'22023',details:JSON.stringify({
      receiptRefId:'retained',failureType:'payment_snapshot_amount_mismatch',
    })}:null,
  },async h=>{
    assert.equal((await h.sync()).status,200);
    const original=structuredClone(h.receipts.get('retained'));
    total=80;
    assert.equal((await h.sync()).status,500);
    assert.equal(h.getRun().status,'failed');
    const [{status,args}]=h.rejectedEvidence;
    assert.equal(status,'running');
    assert.deepEqual(args.p_collection,{
      receiptId:original.id,updatedAt:original.updated_at,observedAt:args.p_rows[0].synced_at,finalAmount:100,runId:2,
    });
    assert.deepEqual(h.receipts.get('retained'),original);
    assert.equal(h.getPayments()[0].amount,100);
    total=100;
    assert.equal((await h.sync()).status,200);
    assert.equal(h.getRun().source_complete,true);
    assert.deepEqual(h.receipts.get('retained'),original);
  });
});

const pagesOf = (rows, total = rows.length) => body =>
  ({ Success: true, Code: 200, Total: total, Data: rows.slice((body.Page - 1) * body.Limit, body.Page * body.Limit) });

test('paging-with-detail: one list read replaces per-receipt detail reads and keeps close completeness', async () => {
  const rows = [withLines(invoice('paid')), withLines(invoice('canceled', 500_000, 4, null)),
    withLines({ ...invoice('outside'), RefDate: '2026-10-07T05:00:00+07:00' })];
  await harness([], { pagingWithDetail: pagesOf(rows) }, async h => {
    const data = await (await h.sync()).json();
    assert.equal(data.ok, true); assert.equal(data.result.collectionSource, 'paging-with-detail');
    assert.equal(h.pagingWithDetailBodies.length, 1); assert.deepEqual(h.detailCalls, []);
    assert.deepEqual(h.pagingWithDetailBodies[0], { Page: 1, Limit: 100, BranchId: 'c39228ba-a452-4cf9-bf34-424ffb151fb8',
      FromDate: '2026-10-06T16:00:00+07:00', ToDate: '2026-10-07T03:00:00+07:00' });
    assert.equal(data.result.fetchedInvoiceCount, 3); assert.equal(data.result.invoiceCount, 2); // 03:00 business-day filter kept
    assert.equal(data.result.paymentSnapshotUnavailableCount, 0); assert.equal(h.getRun().source_complete, true);
    assert.equal((await h.manual()).status, 'closed'); assert.equal((await h.source()).receiptTotal, 1_000_000);
  });
});

test('paging-with-detail: collects every page implied by Total, including more than 100 receipts', async () => {
  const rows = Array.from({ length: 205 }, (_, index) => withLines(invoice('r' + index, 1_000)));
  await harness([], { pagingWithDetail: pagesOf(rows) }, async h => {
    const data = await (await h.sync()).json();
    assert.deepEqual(h.pagingWithDetailBodies.map(body => body.Page), [1, 2, 3]);
    assert.equal(data.result.invoiceCount, 205); assert.equal(data.warning, undefined);
    assert.equal(h.getRun().source_complete, true); assert.equal((await h.source()).receiptTotal, 205_000);
  });
});

for (const [name, reply, code] of [
  ['changed Total', body => ({ ...pagesOf([withLines(invoice('a')), withLines(invoice('b'))])(body), Total: body.Page === 1 ? 2 : 3 }), 'paging_with_detail_total_changed'],
  ['short page', body => ({ Success: true, Total: 2, Data: body.Page === 1 ? [withLines(invoice('a'))] : [] }), 'paging_with_detail_page_count_mismatch'],
  ['duplicate RefId', pagesOf([withLines(invoice('a')), withLines(invoice('A'))]), 'paging_with_detail_duplicate_or_missing_ref_id'],
  ['missing RefId', pagesOf([withLines({ ...invoice('a'), RefID: '' })]), 'paging_with_detail_duplicate_or_missing_ref_id'],
  ['missing lines', pagesOf([invoice('a')]), 'paging_with_detail_lines_missing'],
  ['missing Total', () => ({ Success: true, Data: [withLines(invoice('a'))] }), 'paging_with_detail_total_missing'],
  ['provider failure', () => Response.json({ Success: false, Code: 500, ErrorType: 1 }, { status: 500 }), 'paging_with_detail_failed'],
]) test(`paging-with-detail: ${name} fails the run without saving or completing the day`, async () => {
  await harness([], { pagingWithDetail: reply, limit: 1 }, async h => {
    const response = await h.sync(); const data = await response.json();
    assert.equal(response.status, 500); assert.match(data.error, new RegExp(code));
    assert.equal(h.getRun().status, 'failed'); assert.notEqual(h.getRun().source_complete, true);
    assert.equal(h.receipts.size, 0); assert.equal(h.reconciliationSnapshots.length, 0);
  });
});

test('paging-with-detail: 102 concurrency rejection is retried serially and bounded', async () => {
  let calls = 0;
  const rows = [withLines(invoice('paid'))];
  await harness([], { pagingWithDetail: body => (++calls === 1 ? { Success: false, Code: 102, ErrorType: 102 } : pagesOf(rows)(body)) }, async h => {
    const data = await (await h.sync()).json();
    assert.equal(data.ok, true); assert.equal(calls, 2); assert.equal(h.getRun().source_complete, true);
  });
});

test('legacy list + detail path stays the default when the flag is unset', async () => {
  await harness([invoice('paid')], {}, async h => {
    const data = await (await h.sync()).json();
    assert.equal(data.result.collectionSource, 'paging+detail'); assert.equal(h.pagingWithDetailBodies.length, 0);
    assert.equal(h.detailCalls.length, 1); assert.equal(h.getRun().source_complete, true);
  });
});
