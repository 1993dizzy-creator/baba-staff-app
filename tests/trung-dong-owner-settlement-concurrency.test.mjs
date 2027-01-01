// Real local PostgreSQL: simultaneous calls of the Trung Dong settlement (pinned local-only binaries).
import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {startPushCluster} from './helpers/push-native-pg.mjs';
import {createTrungDongFixture,settle,one} from './helpers/trung-dong-fixture.mjs';

test('a blocked table, a payment in progress and simultaneous calls give one settlement',{timeout:90000},async()=>{
 const cluster=await startPushCluster('trung-dong',{bare:true});try{
  class Database{exec(sql){return cluster.admin.query(sql);}query(sql,args=[]){return cluster.admin.query(sql,args);}}
  await cluster.admin.query('create role postgres');
  const db=await createTrungDongFixture({Database}),a=await cluster.connect(null),b=await cluster.connect('service_role');
  const counts=async()=>Object.values(await one(db,`select (select count(*) from ledger_payable_balance_anchors where party_id=12)::int a,(select count(*) from ledger_transactions where type='owner_payable_settlement' and party_id=12)::int b,
   (select count(*) from ledger_payable_allocations where payment_transaction_id=6790)::int c,(select count(*) from ledger_movements)::int d`));
  const before=await counts();
  // A writer that keeps its row longer than 5 s: refused, nothing written, repeatable.
  await a.query('begin');await a.query('update ledger_payables set updated_at=now() where id=30003');
  await assert.rejects(settle(b),e=>e.code==='55P03');await a.query('rollback');assert.deepEqual(await counts(),before);
  // A payment of a 12/29 receipt holds the party: the settlement waits for it, then both stand.
  await a.query('begin');
  assert.equal((await one(a,'select ledger_pay_payables_v2($1,12,2,$2,14000,$3::jsonb,$4,2) r',[randomUUID(),'2026-12-31T20:00:00+07',JSON.stringify([{payableId:30001,allocatedAmount:14000}]),'isolated'])).r.status,'paid');
  const request=randomUUID(),waiting=Promise.all([settle(b,{request}),settle(db,{request})]);
  await new Promise(resolve=>setTimeout(resolve,300));await a.query('commit');
  const results=await waiting;
  assert.deepEqual(results.map(r=>r.status).sort(),['already_settled','settled']);assert.equal(results[0].payableId,results[1].payableId);
  assert.equal(results.find(r=>r.status==='settled').partyOutstanding,1724000-14000);
  const more=await Promise.all([settle(a,{request:randomUUID()}),settle(b,{request:randomUUID()})]);
  assert.deepEqual(more.map(r=>r.status),['already_settled','already_settled']);
  assert.deepEqual(await counts(),[1,1,280,before[3]+1],'the only new movement is the separate payment');
 }finally{await cluster.stop()}
});
