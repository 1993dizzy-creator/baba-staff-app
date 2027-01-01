// Trung Dong on top of the real Coca-Cola fixture (both formal Coca migrations, registered and converted).
// Synthetic receipts: only the number, the total and the ids fixed by the approved scope are the real ones.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createCocaAnchorFixture,register} from './coca-owner-balance-fixture.mjs';
const read=name=>readFileSync(`supabase/migrations/${name}`,'utf8');
const day=i=>new Date(Date.UTC(2026,10,26+i%33)).toISOString().slice(0,10); // 11/26 - 12/28
// 278 receipts paid by #6790, 15,287,500 in all.
export const PAID=Array.from({length:278},(_,i)=>({id:20000+i,tx:50000+i,amount:i<276?40000+i%4*10000:i===276?60000:47500,date:day(i)}));
export const OPEN=[[30001,214000,'2026-12-29'],[30002,450000,'2026-12-30'],[30003,606000,'2026-12-31']].map(([id,amount,date])=>({id,tx:id+30000,amount,date}));
if(PAID.reduce((sum,r)=>sum+r.amount,0)!==15287500)throw new Error('Fixture total changed');
// The formal file carries the fingerprint of the real 278 allocations; only that value is replaced here.
const FINGERPRINT='24ef36d5aa451432c23bdaac26ae1cb6',formal=read('20270101101913_trung_dong_owner_payable_settlement.sql');
if(formal.split(FINGERPRINT).length!==2)throw new Error('Allocation fingerprint must appear exactly once');
export const MIGRATION=formal.replace(FINGERPRINT,createHash('md5').update(PAID.map(r=>`${r.id}:${r.amount}.000`).join(',')).digest('hex'));
export const one=async(db,sql,args=[])=>(await db.query(sql,args)).rows[0];

export async function createTrungDongFixture({install=true,Database}={}){
  const db=await createCocaAnchorFixture(Database);
  await db.exec(read('20261119071107_coca_cola_owner_payable_balance_anchor.sql'));
  if((await register(db)).status!=='registered')throw new Error('Coca-Cola registration failed');
  await db.exec(read('20261119085058_coca_owner_balance_payable_settlement.sql'));
  const converted=(await one(db,"select ledger_convert_coca_owner_balance_anchor_v1('fixture conversion',2) r")).r;
  if(converted.status!=='converted')throw new Error('Coca-Cola conversion failed');
  const receipts=[{id:2407,tx:5359,amount:40000,date:'2026-11-25'},...PAID,...OPEN];
  await db.exec(`update ledger_parties set name='Trung Đông' where id=12;
    insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,recognition_month,amount,category_id,party_id,source_type,source_key,source_fingerprint,source_synced_at,created_by,confirmed_by)
    values ${receipts.map(r=>`(${r.tx},gen_random_uuid(),'expense','${r.date}T12:00:00+07','${r.date}','${r.date.slice(0,7)}-01',${r.amount},4,12,'inventory_purchase_candidate','td:${r.tx}',md5('td:${r.tx}'),now(),2,2)`).join(',')};
    insert into ledger_payables(id,expense_transaction_id,party_id,original_amount,status)
    values ${receipts.map(r=>`(${r.id},${r.tx},12,${r.amount},'unpaid')`).join(',')};
    insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,amount,party_id,source_snapshot,created_by,confirmed_by,memo) values
      (6170,gen_random_uuid(),'payable_payment','2026-12-02T12:00:00+07','2026-12-02',39600,12,'{}',2,2,'earlier payment of #2407'),
      (6790,'7cd84a12-7340-43a2-911d-ed694b4be72e','payable_payment','2026-12-31T19:15:43+07','2026-12-31',15736000,12,'{"prepayment":true,"allocationMode":"prepayment"}',2,2,'real bank payment');
    insert into ledger_movements(id,transaction_id,fund_account_id,amount) values(3570,6170,2,-39600),(3574,6790,2,-15736000);
    insert into ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount) values(2407,6170,39600),
      ${PAID.map(r=>`(${r.id},6790,${r.amount})`).join(',')};
    update ledger_payables set status='paid' where id in (select payable_id from ledger_payable_allocations where payment_transaction_id=6790);
    update ledger_payables set status='partially_paid' where id=2407;
    insert into ledger_month_closures(month,status) values('2026-11-01','closed');`);
  if(install)await db.exec(MIGRATION);
  return db;
}
export const settle=(db,{request='11111111-1111-4111-8111-111111111111',actor=2,evidence='Owner confirmation 2027-01-01',reason='Owner confirmed balance; no purchase, expense, inventory or cash',...scope}={})=>{
  const s={party:12,date:'2026-12-28',owner:454000,app:-448100,...scope};
  return one(db,'select ledger_settle_trung_dong_owner_balance_v1($1,$2,$3,$4,$5,$6,$7,$8) r',[request,s.party,s.date,s.owner,s.app,evidence,reason,actor]).then(x=>x.r);
};
