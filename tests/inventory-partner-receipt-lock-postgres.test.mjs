import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { billedFixture } from './helpers/inventory-billed-amount-fixture.mjs';
import { nativeInventoryPostgres } from './helpers/inventory-native-postgres.mjs';
import { definition, rows } from './helpers/inventory-writer-integration-fixture.mjs';

const read = name => readFileSync(`supabase/migrations/${name}.sql`, 'utf8');
const schedule = read('20261103095812_support_partner_settlement_schedule');
const partnerBody = definition(schedule, 'public.business_partner_update_v4');
const migration = read('20261229173519_inventory_partner_fk_lock_compatibility');
const policyFields = ['payment_mode','settlement_mode','settlement_rule','settlement_days',
  'default_payment_term_days','default_fund_account_id','is_active'];
async function install(runtime, variant) {
  const db = await billedFixture(runtime.Database);
  const master = read('202608220001_create_business_partner_master');
  const bridge = read('20260824152518_auto_link_business_partners_to_ledger');
  await db.exec(`
    alter table business_partners add column partner_type text default 'other',
      add column settlement_mode text, add column settlement_rule text,
      add column phone text, add column contact_name text, add column memo text,
      add column updated_at timestamptz default now(),
      add constraint business_partners_settlement_policy check (true);
    alter table ledger_parties add column default_payment_term_days integer;
    create table business_partner_subtypes(id bigint primary key, partner_type text, is_active boolean);
    insert into business_partner_subtypes values (21,'other',true);
    alter table business_partners add column partner_subtype_id bigint references business_partner_subtypes(id);
    alter table business_partner_ledger_parties add primary key (business_partner_id),
      add foreign key(business_partner_id) references business_partners(id),
      add foreign key(ledger_party_id) references ledger_parties(id);
    alter table inventory add foreign key(supplier_partner_id) references business_partners(id);
  `);
  await db.exec(master.slice(master.indexOf('create table public.business_partner_audit_logs'),
    master.indexOf('alter table public.business_partners enable')));
  await db.exec(schedule.slice(schedule.indexOf('alter table'), schedule.indexOf('drop function')));
  await db.exec(definition(bridge, 'public.business_partner_ensure_ledger_party_v1'));
  await db.exec(definition(bridge, 'public.business_partner_sync_ledger_party_trigger_v1'));
  await db.exec(bridge.slice(bridge.indexOf('create trigger business_partner_sync_ledger_party_trg'), bridge.indexOf('-- Existing Business Partners')));
  await db.exec(definition(read('202608230004_fix_business_partner_fund_account_eligibility'), 'public.business_partner_fund_account_is_eligible_v1'));
  await db.exec(definition(read('202608240002_add_business_partner_subtypes'), 'public.business_partner_subtype_is_eligible_v1'));
  await db.exec(partnerBody);
  await db.exec(schedule.slice(schedule.indexOf('alter function public.business_partner_update_v4'),
    schedule.indexOf('drop function public.business_partner_review_supplier_alias_v4')));
  if (variant === 'migration') await db.exec(migration);
  return db;
}

const one = async (db, sql, params = []) => (await rows(db,sql,params))[0];
const policy = (mode, account, days, active = true) => ({ payment_mode:mode,
  settlement_mode:days == null ? null : 'scheduled',
  settlement_rule:days == null ? null : 'net_days',
  settlement_days:null, default_payment_term_days:days, default_fund_account_id:account, is_active:active });
const immediate = policy('immediate',1,null);
const postpaid = policy('postpaid',null,7);
const cases = [
  { name:'immediate-to-postpaid', before:immediate, after:postpaid },
  { name:'postpaid-to-immediate', before:postpaid, after:immediate },
  { name:'fund-account', before:immediate, after:policy('immediate',2,null) },
  { name:'term-days', before:postpaid, after:policy('postpaid',null,30) },
  { name:'deactivation', before:immediate, after:policy('immediate',1,null,false) },
  { name:'partner-rollback', before:immediate, after:postpaid, rollback:true },
  { name:'receipt-first', before:immediate, after:postpaid, receiptFirst:true },
  { name:'metadata-only', before:immediate, after:immediate, metadata:true },
  { name:'partner-name', before:immediate, after:immediate, identity:{name:'Won Market'} },
  { name:'partner-type', before:immediate, after:immediate, identity:{type:'supplier'} },
  { name:'partner-subtype', before:immediate, after:immediate, identity:{subtype:21} },
];
const projection = obj => Object.fromEntries(policyFields.map(k=>[k,obj[k]]));
const identityFields = ({name,partner_type,partner_subtype_id}) => ({name,partner_type,partner_subtype_id});
const configure = (db, value) => db.query(`update business_partners set payment_mode=$1,settlement_mode=$2,settlement_rule=$3,
  settlement_days=$4,default_payment_term_days=$5,default_fund_account_id=$6,is_active=$7 where id=10`,policyFields.map(k=>value[k]));
const edit = (db, value, { name='Won Mart',type='other',subtype=null } = {}) => one(db,`select public.business_partner_update_v4(
  10,$8,$9,$1,$2,$3,$5,$6,$10,null,null,'concurrency probe',$7,null,2,$4) result`,
  [...policyFields.map(k=>value[k]),name,type,subtype]).then(r=>r.result);
const purchase = (db, expected) => one(db,`select public.inventory_update_with_audit_v1(
  1,$1,$2,'2026-10-11',1,'purchase','quick_save','2026-10-11') result`,
  [JSON.stringify(expected),JSON.stringify({quantity:13,purchase_price:20000,supplier:'Won Mart',supplier_partner_id:10,billed_amount_mode:'auto'})])
  .then(r=>r.result);

async function observe(db, client, blocker, settled) {
  for (let i=0;i<120;i++) {
    if (settled()) return 'completed';
    const state = await one(db,'select wait_event, pg_blocking_pids(pid) blockers from pg_stat_activity where pid=$1',[client.processID]);
    if (state.blockers.includes(blocker.processID)) return state.wait_event;
    await delay(10);
  }
  assert.fail('Expected completion or known PostgreSQL blocker');
}

async function receiptState(db, r) {
  const id = r.inventoryLogId;
  const log = await one(db,`select item_id,source_actor_user_id,purchase_supplier_partner_id,prev_quantity,new_quantity,
    change_quantity,new_purchase_price,reason,source,billed_amount_mode,billed_amount from inventory_logs where id=$1`,[id]);
  const candidate = await one(db,`select status,proposed_amount,proposed_party_id,resolved_transaction_id from ledger_candidates
    where source_type='inventory_purchase_log' and source_key=$1`,[`inventory-log:${id}`]);
  const txId = candidate?.resolved_transaction_id;
  const partner = (await one(db,'select to_jsonb(p) p from business_partners p where id=10')).p;
  return {
    result: {status:r.status, projectionStatus:r.ledgerSync?.status, projectionCode:r.ledgerSync?.code},
    inventory: await one(db,'select quantity,supplier_partner_id,purchase_price from inventory where id=1'),
    inventoryLog:log, candidate: candidate && {status:candidate.status,proposed_amount:candidate.proposed_amount,proposed_party_id:candidate.proposed_party_id},
    transaction: await one(db,`select type,status,amount,party_id,created_by,confirmed_by,
      source_snapshot->>'paymentVerification' as payment_verification from ledger_transactions where id=$1`,[txId]) ?? null,
    payable: await rows(db,'select status,original_amount,due_date::text,party_id from ledger_payables where expense_transaction_id=$1',[txId]),
    movements: await rows(db,'select fund_account_id,amount from ledger_movements where transaction_id=$1 order by fund_account_id',[txId]),
    ledgerAudit: await rows(db,`select action,entity_type,actor_user_id from ledger_audit_logs
      where entity_id=$1 and entity_type='transaction' or entity_id=$2 and entity_type='candidate' order by id`,
      [txId, (await one(db,'select id from ledger_candidates where source_key=$1',[`inventory-log:${id}`]))?.id]),
    partnerAudit: (await rows(db,'select actor_user_id,action,before_snapshot,after_snapshot from business_partner_audit_logs order by id')).map(a=>({
      ...a, before_snapshot:{...projection(a.before_snapshot),...identityFields(a.before_snapshot)},
      after_snapshot:{...projection(a.after_snapshot),...identityFields(a.after_snapshot)}})),
    partner: projection(partner),
    partnerIdentity: identityFields(partner),
    party: await one(db,'select name,default_payment_term_days,is_active from ledger_parties where id=10'),
  };
}

async function runCase(runtime, variant, scenario) {
  const db = await install(runtime, variant);
  const editor = await runtime.connect(db.name), receiver = await runtime.connect(db.name);
  const rootSnapshot = () => one(db,`select (select to_jsonb(l) from inventory_logs l where id=100) log,
    (select jsonb_agg(to_jsonb(tx) order by id) from ledger_transactions tx where source_key='inventory-log:100') ledger`);
  let pending;
  try {
    await configure(db,scenario.before);
    await editor.query("set role service_role; set statement_timeout='5s'");
    await receiver.query("set role service_role; set statement_timeout='5s'");
    const expected = (await one(db,'select to_jsonb(i) row from inventory i where id=1')).row;
    const historical = await rootSnapshot();
    let r, wait, beforeRelease;
    const visible = () => one(db,`select quantity,
      (select count(*)::int from inventory_logs where id<>100) receipts,
      (select count(*)::int from business_partner_audit_logs) partner_audits
      from inventory where id=1`);
    if (scenario.receiptFirst) {
      await receiver.query('begin');
      r = await purchase(receiver,expected);
      let done = false;
      pending = edit(editor,scenario.after,scenario.identity).finally(()=>{done=true;});
      pending.catch(()=>{});
      wait = await observe(db,editor,receiver,()=>done);
      beforeRelease = await visible();
      await receiver.query('commit');
      assert.equal((await pending).status,'updated');
    } else {
      await editor.query('begin');
      assert.equal((await edit(editor,scenario.after,scenario.identity)).status,'updated');
      let done = false;
      pending = purchase(receiver,expected).finally(()=>{done=true;});
      pending.catch(()=>{});
      wait = await observe(db,receiver,editor,()=>done);
      beforeRelease = await visible();
      await editor.query(scenario.rollback?'rollback':'commit');
      r = await pending;
    }
    assert.equal(r.status,'ok');
    const final = await receiptState(db,r);
    assert.equal(Number(final.inventory.quantity),13);
    assert.equal(Number(final.inventoryLog.change_quantity),3);
    assert.equal(Number(final.inventoryLog.purchase_supplier_partner_id),10);
    assert.equal(Number(final.candidate.proposed_amount),60000);
    assert.equal(final.partnerAudit.length,scenario.rollback?0:1);
    assert.deepEqual(final.partner,scenario.rollback?scenario.before:scenario.after);
    assert.deepEqual(final.partnerIdentity,{name:scenario.identity?.name??'Won Mart',
      partner_type:scenario.identity?.type??'other',partner_subtype_id:scenario.identity?.subtype??null});
    assert.equal((await visible()).receipts,1);
    assert.deepEqual(await rootSnapshot(),historical,'prior purchase and accounting must remain intact');
    console.log(JSON.stringify({variant,scenario:scenario.name,wait,beforeRelease,...final}));
    return {final,wait,beforeRelease};
  } finally {
    await editor.query('rollback').catch(()=>{});
    await receiver.query('rollback').catch(()=>{});
    await pending?.catch(()=>{});
    await editor.end();
    await receiver.end();
    await db.close();
  }
}

test('native PostgreSQL: purchase projection under partner policy races', {timeout:120000}, async t=>{
  const runtime = await nativeInventoryPostgres({testContext:t});
  console.log(runtime.version);
  try {
    for (const scenario of cases) {
      const baseline = await runCase(runtime,'old',scenario);
      const patched = await runCase(runtime,'migration',scenario);
      assert.deepEqual(patched.final,baseline.final,`migration diverged in ${scenario.name}`);
      assert.notEqual(baseline.wait,'completed');
      assert.equal(patched.wait,scenario.metadata?'completed':baseline.wait);
      assert.equal(patched.beforeRelease.receipts,scenario.metadata?1:0);
      console.log(JSON.stringify({comparison:scenario.name,migrationMatchesBaseline:true}));
    }
  } finally { await runtime.stop(); }
});
