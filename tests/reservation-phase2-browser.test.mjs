// Isolated Next build of the real reservation page/routes + real signed sessions + PGlite.
// No repository .env is loaded. Test binaries: .local/browser-qa/node_modules/playwright.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fixture, create, ingest, rpc, json, queryRows } from './helpers/reservation-hardening-fixture.mjs';
import { getBusinessDate } from '../lib/common/business-time.ts';
import { createServerSessionToken } from '../lib/auth/session-token.ts';
import { reservationText } from '../lib/text/reservations.ts';
import { reservationTables } from '../lib/reservations/policy.ts';
import { addStoreDays } from '../lib/store-settings/business-time-core.ts';

test('reservation browser → signed API → isolated DB: KO/VI, responsive UI, create/edit/confirm, conflict and Inbox', {timeout:180000}, async t=>{
  const autoOnly=process.env.BABA_RESERVATION_BROWSER_AUTO_ONLY==='1';
  const fix01=process.env.BABA_RESERVATION_BROWSER_FIX01==='1';
  const autoEvidence = fix01 ? 'fix01-browser' : 'browser';
  const root=process.cwd();const work=path.resolve(process.env.BABA_RESERVATION_BROWSER_OUTPUT
    ?? (autoOnly ? '.local/baba-zalo-reservation-01-auto-reservation/'+autoEvidence : '.local/reservation-phase2'));
  const preview=path.join(work,'preview');
  const put=(file,text)=>{const target=path.join(preview,file);mkdirSync(path.dirname(target),{recursive:true});writeFileSync(target,text);};
  mkdirSync(path.join(work,'tmp'),{recursive:true});
  put('package.json',JSON.stringify({name:'baba-reservation-offline-check',private:true,version:'1.0.0'}));
  put('tsconfig.json',JSON.stringify({compilerOptions:{target:'ES2022',lib:['dom','esnext'],strict:true,noEmit:true,skipLibCheck:true,
    esModuleInterop:true,module:'esnext',moduleResolution:'bundler',jsx:'react-jsx',resolveJsonModule:true,allowImportingTsExtensions:true,
    baseUrl:root,paths:{'@/*':['./*']},plugins:[{name:'next'}]},include:['**/*.ts','**/*.tsx','.next/types/**/*.ts'],exclude:['node_modules']}));
  put('next.config.mjs','export default { devIndicators:false, experimental:{externalDir:true} };');
  put('postcss.config.mjs',readFileSync('postcss.config.mjs','utf8'));
  put('app/layout.tsx',`import {LanguageProvider} from '@/lib/language-context';import '@/app/globals.css';
    export default function Layout({children}:{children:React.ReactNode}){return <html><body><LanguageProvider>{children}</LanguageProvider></body></html>}`);
  put('app/tables/layout.tsx',`export {default} from '@/app/(protected)/tables/layout';`);
  put('app/tables/reservations/page.tsx',`export {default} from '@/app/(protected)/tables/reservations/page';`);
  put('app/login/page.tsx','export default function Login(){return <main>Offline login boundary</main>}');
  put('public/icons/zalo.svg',readFileSync('public/icons/zalo.svg','utf8'));
  for(const route of ['route.ts','[id]/route.ts','[id]/confirm/route.ts','[id]/transition/route.ts','[id]/tables/route.ts',
    'inbox/route.ts','inbox/[id]/route.ts','inbox/[id]/dismiss/route.ts','inbox/[id]/reprocess/route.ts']) {
    // Copy only tiny route adapters. Their imports resolve to actual repository server code.
    put('app/api/tables/reservations/'+route,readFileSync('app/api/tables/reservations/'+route,'utf8'));
  }
  if(!existsSync(path.join(preview,'node_modules'))) symlinkSync(path.join(root,'node_modules'),path.join(preview,'node_modules'),'junction');
  const db=await fixture();const today=getBusinessDate();let queue=Promise.resolve();const rpcLog=[];
  await db.exec("alter table public.users add column username text, add column name text, add column full_name text, add column part text, add column position text;");
  await db.exec("update public.users set username='synthetic',name='Synthetic employee'");
  const sample=await create(db,{customerName:'SYNTHETIC PRIVATE CUSTOMER',customerContact:'SYNTHETIC PRIVATE CONTACT',
    note:'SYNTHETIC PRIVATE NOTE',reservedAt:`${today}T19:00:00+07:00`});
  const confirmed=await create(db,{customerName:'Khách thử nghiệm tên dài để kiểm tra khả năng xuống dòng trong giao diện đặt bàn',reservedAt:`${today}T20:00:00+07:00`});
  await rpc(db,'reservation_transition_v1',[4,confirmed.id,1,'confirmed',null]);
  const inboxText=`@Bot đặt BABA 신규 예약\n예약자: 합성고객, ${today} 오후 7시, 4명`;
  const inbox=await ingest(db,{message_text:inboxText,raw_payload:{text:inboxText}});
  const quarantined=await ingest(db,{status:'quarantined',quarantine_reason:'unknown_event_shape',message_id:null,chat_id:null,
    message_text:null,payload_sha256:'b'.repeat(64),raw_payload:{unknownShape:'SYNTHETIC QUARANTINED ORIGINAL'}});
  const inboxBarName = 'Nguyễn Thị Phương Anh Bảo Ngọc Trần Hoàng Minh Châu Vũ Đặng Khánh Linh';
  const barSeats = Array.from({ length: 11 }, (_, i) => 'BAR' + (i + 1));
  const linkedText = '예약자: 과거이름 2명';
  const sameDayName = 'Synthetic same-day unassigned';
  let inboxBooking;
  let inquiry;
  if (!autoOnly) {
    await db.exec(readFileSync('supabase/migrations/20261228122904_reservation_inbox_summary.sql', 'utf8'));
    const linked = await ingest(db, { message_id: 'inbox-summary-bar', message_text: linkedText, sender_name: 'Baba Han' });
    inquiry = await ingest(db, { message_id: 'inbox-summary-inquiry', message_text: `예약 문의?\n예약자: 문의고객, ${today} 21:10 2명` });
    const sameDay = await ingest(db, { message_id: 'inbox-summary-same-day', message_text: linkedText });
    await create(db, { sourceInboxId: sameDay.inboxId, customerName: sameDayName, reservedAt: `${today}T21:10:00+07:00` });
    inboxBooking = await create(db, { sourceInboxId: linked.inboxId, customerName: inboxBarName,
      partySize: barSeats.length, reservedAt: `${addStoreDays(today, 1)}T02:59:00+07:00` });
    await rpc(db, 'reservation_transition_v1', [4, inboxBooking.id, 1, 'confirmed', null]);
    await db.query(`insert into reservation_private.reservation_events(reservation_id, event_type, changes)
      values ($1, 'reservation_created', '{"systemActor":"reservation_auto"}'),
             ($1, 'status_changed', '{"systemActor":"reservation_pos"}'),
             ($1, 'reservation_updated', '{}')`, [inboxBooking.id]);
    await db.query(`insert into reservation_private.reservation_table_links(reservation_id, table_id, planned_range, linked_by)
      select r.id, c.id, tstzrange(r.reserved_at, r.reserved_at + interval '150 minutes', '[)'), 4
      from reservation_private.reservations r cross join reservation_private.table_catalog c
      where r.id = $1 and c.id = any($2::uuid[])`,
    [inboxBooking.id, reservationTables.filter(t => barSeats.includes(t.name)).map(t => t.id)]);
  }
  const transport=http.createServer((req,res)=>{
    queue=queue.then(async()=>{
      res.setHeader('Content-Type','application/json');
      try {
        const url=new URL(req.url,'http://127.0.0.1');
        if(url.pathname==='/rest/v1/users') {
          const id=Number(url.searchParams.get('id')?.replace('eq.',''));
          const rows=await queryRows(db,'select * from public.users where id=$1',[id]);
          res.end(JSON.stringify(rows));return;
        }
        const fn=url.pathname.replace('/rest/v1/rpc/','');
        if(!/^reservation_[a-z_]+_v1$/.test(fn)) {res.statusCode=404;res.end('{}');return;}
        let text='';for await(const chunk of req)text+=chunk;
        const args=JSON.parse(text);const entries=Object.entries(args);
        const sql=`select public.${fn}(${entries.map(([key],i)=>`${key} => $${i+1}${['p_input','p_entry'].includes(key)?'::jsonb':''}`).join(',')}) data`;
        const result=await db.query(sql,entries.map(([key,value])=>['p_input','p_entry'].includes(key)?JSON.stringify(value):value));
        rpcLog.push(fn);res.end(JSON.stringify(result.rows[0].data));
      } catch(e) {res.statusCode=400;res.end(JSON.stringify({code:e.code??'XX000',message:'offline fixture error'}));}
    }).catch(()=>{res.statusCode=500;res.end('{}');});
  });
  await new Promise(resolve=>transport.listen(0,'127.0.0.1',resolve));const transportPort=transport.address().port;
  const secret='offline-reservation-browser-session-secret-32';const oldSecret=process.env.BABA_SESSION_SECRET;
  const oldTemp=process.env.TEMP,oldTmp=process.env.TMP;
  process.env.BABA_SESSION_SECRET=secret;
  process.env.TEMP=path.join(work,'tmp');process.env.TMP=path.join(work,'tmp');
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,
    TEMP:path.join(work,'tmp'),TMP:path.join(work,'tmp'),NEXT_TELEMETRY_DISABLED:'1',
    NEXT_PUBLIC_SUPABASE_URL:`http://127.0.0.1:${transportPort}`,SUPABASE_SERVICE_ROLE_KEY:'offline-synthetic-key',
    NEXT_PUBLIC_SUPABASE_ANON_KEY:'offline-synthetic-key',BABA_SESSION_SECRET:secret,ZALO_BOT_WEBHOOK_POC_ALLOWED_GROUP_IDS:'offline-group'};
  const next=path.resolve('node_modules/next/dist/bin/next');const buildLog=path.join(work,'preview-build.log');
  let server,browser;const contexts=[];let descriptor;
  try {
    descriptor=openSync(buildLog,'w');
    const build=spawnSync(process.execPath,[next,'build','--webpack'],{cwd:preview,env,windowsHide:true,stdio:['ignore',descriptor,descriptor],timeout:120000});
    closeSync(descriptor);descriptor=undefined;
    assert.equal(build.status,0,readFileSync(buildLog,'utf8').slice(-6000));
    t.diagnostic('isolated reservation Next production build PASS');
    const probe=http.createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
    const serverLog=openSync(path.join(work,'preview-server.log'),'w');
    server=spawn(process.execPath,[next,'start','--hostname','127.0.0.1','--port',String(port)],{cwd:preview,env,windowsHide:true,stdio:['ignore',serverLog,serverLog]});
    closeSync(serverLog);
    const origin=`http://127.0.0.1:${port}`;
    for(let n=0;n<100;n++) {try{if((await fetch(origin+'/login')).ok)break;}catch{}await new Promise(resolve=>setTimeout(resolve,50));}
    const {chromium}=await import(pathToFileURL(path.resolve(process.env.BABA_RESERVATION_PLAYWRIGHT
      ?? '.local/browser-qa/node_modules/playwright/index.mjs')).href);
    browser=await chromium.launch({channel:'chrome',headless:true,env:{...env}});
    const errors=[];
    async function session(lang='ko',role='leader',width=390) {
      const context=await browser.newContext({viewport:{width,height:900},locale:lang==='ko'?'ko-KR':'vi-VN'});contexts.push(context);
      const id=role==='staff'?5:4;
      await context.addCookies([{name:'baba_session',value:createServerSessionToken(id),url:origin}]);
      await context.addInitScript(({lang,role,id})=>localStorage.setItem('baba_user',JSON.stringify({language:lang,role,id})),{lang,role,id});
      const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',route=>{
        const u=new URL(route.request().url());
        if(u.hostname!=='127.0.0.1' && u.protocol!=='data:') return route.abort();return route.continue();
      });
      await page.goto(origin+'/tables/reservations');await page.getByRole('heading',{name:reservationText[lang].title,exact:true}).waitFor();
      await page.getByRole('button',{name:reservationText[lang].refresh,exact:true}).waitFor();
      await page.waitForFunction(()=>!document.querySelector('[role="status"]')?.textContent?.includes('…'));
      return page;
    }
    async function fit(page,label) {
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),label+' page overflow');
      assert.ok(await page.evaluate(()=>[...document.querySelectorAll('dialog[open]')].every(d=>d.scrollWidth<=d.clientWidth+1)),label+' modal overflow');
    }
    if(autoOnly) {
      await t.test('KO/VI at 320/390/1280 show BAR group and replace seats through the signed route', async()=>{
        const old=await session('ko','leader',320);
        await old.getByText('SYNTHETIC PRIVATE CUSTOMER',{exact:true}).click();
        await old.getByRole('dialog').getByText(reservationText.ko.noTable,{exact:true}).first().waitFor();
        assert.equal(await old.getByRole('button',{name:reservationText.ko.changeTables,exact:true}).count(),0);
        await old.close();

        // POS execution is certified separately on native PostgreSQL. Supply its schema for the UI fixture.
        await db.exec("alter table reservation_private.reservations alter column updated_by drop not null, add constraint reservations_update_actor check(updated_by is not null or status in ('arrived','completed')); create table reservation_private.pos_links(reservation_id bigint, removed_at timestamptz);");
        for(const name of ['20261224133143_reservation_duration_and_overlap_review','20261225164439_reservation_auto_registration','20261225164607_reservation_replace_tables'])
          await db.exec(readFileSync('supabase/migrations/'+name+'.sql','utf8'));
        const sent=new Date(Date.now()-1000).toISOString();
        const reservedAt=new Date(Date.now()+5*60_000).toISOString();
        const ingested=await rpc(db,'reservation_zalo_ingest_auto_v1',[json({
          status:'received',chat_type:'GROUP',chat_id:'offline-group',message_id:'phase-c-bar',
          event_name:'message.text.received',message_text:'synthetic',payload_sha256:'c'.repeat(64),raw_payload:{},message_at:sent,
        }),json({customerName:'Synthetic Phase C BAR',reservedAt,partySize:3,tableNames:['BAR1','BAR2','BAR3'],bar:true}),sent]);
        assert.equal(ingested.status,'stored');
        const group=(await queryRows(db,"select id from reservation_private.reservations where customer_name='Synthetic Phase C BAR'"))[0];
        if (fix01) {
          await db.exec('create schema pos_open_orders_private; create table pos_open_orders_private.runs(id uuid primary key); create table pos_open_orders_private.orders(order_id text); create table public.pos_sales_sync_runs(id bigint primary key); create table public.pos_sales_receipts(id bigint primary key);');
          await db.exec(readFileSync('supabase/migrations/20261225171554_reservation_auto_safety_fix.sql','utf8'));
        }
        for(const lang of ['ko','vi'])for(const width of [320,390,1280]) {
          const page=await session(lang,'leader',width); const copy=reservationText[lang];
          await page.getByText('Synthetic Phase C BAR',{exact:true}).click();
          const dialog=page.getByRole('dialog');
          await dialog.getByRole('img',{name:'Zalo',exact:true}).waitFor();
          await dialog.getByRole('button',{name:copy.changeTables,exact:true}).click();
          const picks=dialog.getByRole('combobox',{name:copy.targetTable,exact:true});
          assert.equal(await picks.count(),3);
          for(const select of await picks.all()) {
            assert.equal(await select.locator('option').filter({hasText:/^3$/}).count(),0);
            assert.equal(await select.locator('option').filter({hasText:/^BAR3$/}).count()>0 || (await picks.allTextContents()).join(' ').includes('BAR3'),true);
          }
          assert.equal(await dialog.getByText(copy.autoAssigned,{exact:true}).isVisible(),false);
          await fit(page,lang+width+' BAR replacement');
          await page.screenshot({path:path.join(work,lang+'-'+width+'-replace.png'),fullPage:true});
          if(lang==='vi'&&width===1280) {
            await picks.first().selectOption({label:'BAR7'});
            if(fix01) {
              await dialog.getByRole('spinbutton',{name:copy.party,exact:true}).fill('4');
              assert.equal(await dialog.getByRole('button',{name:copy.save,exact:true}).isDisabled(),true);
              await dialog.getByRole('button',{name:copy.addSeat,exact:true}).click();
              await picks.last().selectOption({label:'BAR8'});
            }
            await dialog.getByRole('button',{name:copy.save,exact:true}).click();
            await dialog.getByRole('button',{name:copy.changeTables,exact:true}).waitFor();
            const row=(await queryRows(db,'select reservation_private.reservation_json($1,true) r',[group.id]))[0].r;
            assert.equal(row.tables.length,fix01?4:3);
            assert.equal(row.partySize,fix01?4:3);
            assert.ok(row.tables.some(table=>table.tableId===reservationTables.find(t=>t.name==='BAR7').id));
          }
          await page.close();
        }
        assert.ok(rpcLog.includes(fix01?'reservation_replace_tables_party_v1':'reservation_replace_tables_v1'));
        assert.deepEqual(errors,[]);
      });
      return;
    }
    await t.test('KO/VI at 320/390/430/1280: actual BABA navigation, loading completion, calendar and mobile/desktop detail sheets',async()=>{
      for(const lang of ['ko','vi'])for(const width of [320,390,430,1280]) {
        const page=await session(lang,'leader',width);const copy=reservationText[lang];
        await page.getByRole('button',{name:copy.create,exact:true}).click();
        const dialog=page.getByRole('dialog');await dialog.getByRole('textbox',{name:copy.name,exact:true}).waitFor();
        await fit(page,lang+width);await page.screenshot({path:path.join(work,`${lang}-${width}-form.png`),fullPage:true});
        const box=await dialog.boundingBox();if(width<768)assert.ok(box.y+box.height>895);else assert.ok(box.x>0 && box.y>0);
        await dialog.getByRole('button',{name:copy.close,exact:true}).click();
        await page.getByRole('button',{name:copy.schedule,exact:true}).click();
        await page.locator('button[aria-label^="'+today.slice(0,7)+'"]').first().waitFor();
        await fit(page,lang+width);await page.screenshot({path:path.join(work,`${lang}-${width}-calendar.png`),fullPage:true});
        await page.close();
      }
    });
    await t.test('manual create + table assignment, edit without overwriting masked contact, confirmation and actual partial assignment conflict',async()=>{
      const page=await session();const copy=reservationText.ko;
      async function register(name) {
        await page.getByRole('button',{name:copy.create,exact:true}).click();const d=page.getByRole('dialog');
        await d.getByRole('textbox',{name:copy.name,exact:true}).fill(name);
        await d.getByRole('textbox',{name:copy.contact,exact:true}).fill('SYNTHETIC-KEEP-CONTACT');
        await d.getByLabel(copy.table,{exact:true}).selectOption(reservationTables.find(table=>table.name==='1').id);
        await d.getByRole('button',{name:copy.save,exact:true}).click();
        await page.getByRole('dialog').getByText(name,{exact:true}).waitFor();
      }
      await register('Synthetic browser one');
      await page.getByRole('dialog').getByRole('button',{name:copy.edit,exact:true}).click();
      await page.getByRole('dialog').getByLabel(copy.party,{exact:true}).fill('7');
      await page.getByRole('dialog').getByRole('button',{name:copy.save,exact:true}).click();
      await page.getByRole('dialog').getByRole('button',{name:copy.confirm,exact:true}).click();
      await page.getByRole('dialog').getByText(copy.states.confirmed,{exact:true}).first().waitFor();
      const row=(await queryRows(db,"select customer_contact,party_size,status from reservation_private.reservations where customer_name='Synthetic browser one'"))[0];
      assert.deepEqual(row,{customer_contact:'SYNTHETIC-KEEP-CONTACT',party_size:7,status:'confirmed'});
      await page.getByRole('dialog').getByRole('button',{name:copy.close,exact:true}).click();
      await register('Synthetic browser conflict');
      await page.getByRole('dialog').getByText(copy.partial,{exact:true}).waitFor();
      assert.equal((await queryRows(db,"select count(*)::int n from reservation_private.reservations where customer_name='Synthetic browser conflict'"))[0].n,1);
      await page.screenshot({path:path.join(work,'ko-conflict.png'),fullPage:true});
      await page.getByRole('dialog').getByText(copy.assign,{exact:true}).filter({visible:true}).click();
      await page.getByRole('dialog').getByRole('combobox',{name:copy.table,exact:true}).selectOption(reservationTables.find(table=>table.name==='2').id);
      await page.getByRole('dialog').getByRole('button',{name:copy.assign,exact:true}).click();
      await page.getByRole('dialog').getByText(copy.partial,{exact:true}).waitFor({state:'hidden'});
      assert.equal((await queryRows(db,"select count(*)::int n from reservation_private.reservation_table_links l join reservation_private.reservations r on r.id=l.reservation_id where r.customer_name='Synthetic browser conflict' and l.released_at is null"))[0].n,1);
      await page.close();
    });
    await t.test('actual stale version 409 shows fresh data and does not double-confirm',async()=>{
      const page=await session();const copy=reservationText.ko;
      await page.getByRole('button',{name:copy.detail+' #'+sample.id,exact:true}).click();
      await page.getByRole('dialog').getByRole('button',{name:copy.confirm,exact:true}).waitFor();
      await rpc(db,'reservation_update_v1',[4,sample.id,1,json({partySize:6})]);
      await page.getByRole('dialog').getByRole('button',{name:copy.confirm,exact:true}).click();
      await page.getByRole('dialog').getByText(copy.conflict,{exact:true}).waitFor();
      assert.equal((await queryRows(db,'select status from reservation_private.reservations where id=$1',[sample.id]))[0].status,'pending');
      await page.getByRole('dialog').getByRole('button',{name:copy.confirm,exact:true}).click();
      await page.getByRole('dialog').getByText(copy.states.confirmed,{exact:true}).first().waitFor();
      assert.equal((await queryRows(db,"select count(*)::int n from reservation_private.reservation_events where reservation_id=$1 and event_type='status_changed'",[sample.id]))[0].n,1);
      await page.close();
    });
    await t.test('Inbox displays the original and editable draft together, then uses the same key on failed registration retry',async()=>{
      const page=await session();const copy=reservationText.ko;
      const initialInbox=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/tables/reservations/inbox');
      await page.getByRole('button',{name:copy.inbox,exact:true}).click();
      assert.equal(new URL((await initialInbox).url()).searchParams.get('status'),'received,linked,quarantined');
      await page.getByRole('button').filter({hasText:'합성고객'}).click();
      const detail=page.getByRole('dialog',{name:copy.inboxId});
      await detail.getByText(inboxText.replace('@Bot đặt BABA ',''),{exact:true}).waitFor();
      assert.equal(await detail.getByLabel(copy.name,{exact:true}).inputValue(),'합성고객');
      assert.equal(await detail.getByLabel(copy.visitDay,{exact:true}).inputValue(),today);
      assert.equal(await detail.getByLabel(copy.time,{exact:true}).inputValue(),'19:00');
      assert.equal(await detail.getByLabel(copy.party,{exact:true}).inputValue(),'4');
      assert.equal((await queryRows(db,'select count(*)::int n from reservation_private.reservations where source_inbox_id=$1',[inbox.inboxId]))[0].n,0);
      await detail.getByText(copy.inboxOptions,{exact:true}).click();
      const tableId=reservationTables.find(table=>table.name==='4').id;
      await detail.getByLabel(copy.table,{exact:true}).selectOption(tableId);
      const writes=[];
      await page.route('**/api/tables/reservations',route=>{
        if(route.request().method()!=='POST')return route.continue();
        writes.push(route.request().postDataJSON());
        return writes.length===1 ? route.fulfill({status:503,json:{ok:false,code:'unavailable'}}) : route.continue();
      });
      await detail.getByLabel(copy.name,{exact:true}).fill('Synthetic Inbox candidate');
      const submit=detail.getByRole('button',{name:copy.create,exact:true});
      await submit.click();
      await detail.getByRole('alert').waitFor();
      assert.equal(await detail.getByLabel(copy.name,{exact:true}).inputValue(),'Synthetic Inbox candidate');
      await submit.click();
      await page.getByRole('dialog').getByText('Synthetic Inbox candidate',{exact:true}).waitFor();
      await page.getByRole('dialog').getByRole('img',{name:'Zalo',exact:true}).waitFor();
      assert.equal(writes.length,2);
      assert.deepEqual(writes[0],writes[1]);
      assert.equal(writes[1].sourceInboxId,inbox.inboxId);
      assert.deepEqual((await queryRows(db,'select status, message_text from reservation_private.inbox where id=$1',[inbox.inboxId]))[0],
        {status:'linked',message_text:inboxText});
      assert.equal((await queryRows(db,'select count(*)::int n from reservation_private.reservations where source_inbox_id=$1',[inbox.inboxId]))[0].n,1);
      assert.equal((await queryRows(db,`select l.table_id::text from reservation_private.reservation_table_links l
        join reservation_private.reservations r on r.id=l.reservation_id
        where r.source_inbox_id=$1 and l.released_at is null`,[inbox.inboxId]))[0].table_id,tableId);
      await page.getByRole('dialog').getByRole('button',{name:copy.close,exact:true}).click();
      await page.getByRole('button',{name:new RegExp(`^${copy.filter}:`)}).click();
      await page.getByRole('button',{name:copy.inboxStates.quarantined,exact:true}).click();
      await page.getByRole('button').filter({hasText:copy.inboxStates.quarantined}).click();
      await page.getByRole('dialog').getByText(JSON.stringify({unknownShape:'SYNTHETIC QUARANTINED ORIGINAL'}),{exact:true}).waitFor();
      await page.getByRole('dialog').getByRole('button',{name:copy.reprocess,exact:true}).click();
      await page.getByRole('dialog').getByText(copy.inboxStates.quarantined,{exact:true}).waitFor();
      assert.equal(await page.getByRole('dialog').getByRole('button',{name:copy.create,exact:true}).count(),0);
      await page.getByRole('dialog').getByRole('button',{name:copy.dismiss,exact:true}).click();
      await page.getByRole('dialog').getByLabel(copy.reviewNote,{exact:true}).fill('Synthetic dismissal note');
      await page.getByRole('dialog').getByRole('button',{name:copy.dismiss,exact:true}).click();
      await page.getByRole('dialog').locator('[data-state="dismissed"]').getByText(copy.inboxStates.dismissed,{exact:true}).waitFor();
      assert.equal((await queryRows(db,'select review_note from reservation_private.inbox where id=$1',[quarantined.inboxId]))[0].review_note,
        'Synthetic dismissal note');
      await page.getByRole('dialog').getByRole('button',{name:copy.close,exact:true}).click();
      const inboxStatuses=['dismissed',''];
      for(const status of inboxStatuses) {
        await page.getByRole('button',{name:new RegExp(`^${copy.filter}:`)}).click();
        const next=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/tables/reservations/inbox');
        await page.getByRole('button',{name:copy.inboxStates[status],exact:true}).click();
        const response=await next;
        const expected=status?'dismissed':'received,linked,quarantined';
        assert.equal(new URL(response.url()).searchParams.get('status'),expected);
        const {items}=await response.json();
        assert.equal(items.some(item=>item.id===quarantined.inboxId),status==='dismissed');
      }
      await page.close();
    });
    await t.test('Inbox summary and disclosures fit Korean and Vietnamese at 320px and 390px', async () => {
      for (const lang of ['ko', 'vi']) for (const width of [320, 390]) {
        const page = await session(lang, 'leader', width), copy = reservationText[lang];
        const requests = [];
        const rpcStart = rpcLog.length;
        page.on('request', req => {
          const endpoint = new URL(req.url()).pathname;
          if (endpoint.startsWith('/api/tables/reservations/inbox')) requests.push(endpoint);
        });
        await page.getByRole('button', { name: copy.inbox, exact: true }).click();
        const card = page.getByRole('button').filter({ hasText: inboxBarName });
        await card.getByText('BAR11', { exact: true }).waitFor();
        assert.equal(await card.getByRole('img', { name: 'Zalo' }).count(), 1);
        assert.equal(await card.getByText(copy.inboxStates.linked, { exact: true }).count(), 1);
        assert.equal(await card.getByText(copy.guestCount.replace('{count}', '11'), { exact: true }).count(), 1);
        assert.ok((await card.innerText()).includes('02:59'));
        assert.ok((await card.innerText()).includes(copy.businessDay));
        assert.ok(!(await card.innerText()).includes('#'));
        assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        for (const seat of barSeats) await card.getByText(seat, { exact: true }).waitFor();
        assert.deepEqual(requests, ['/api/tables/reservations/inbox']);
        assert.deepEqual(rpcLog.slice(rpcStart).filter(fn => fn.startsWith('reservation_inbox_')),
          ['reservation_inbox_list_v1']);
        await fit(page, lang + width);
        const inquiryCard = page.getByRole('button').filter({ hasText: `${copy.inboxId} #${inquiry.inboxId}` });
        await inquiryCard.getByText(copy.inboxNeedsReview, { exact: true }).waitFor();
        assert.ok(!(await inquiryCard.innerText()).includes('문의고객'));
        assert.ok(!(await inquiryCard.innerText()).includes(copy.inboxBeforeAssignment));
        const sameDayCard = page.getByRole('button').filter({ hasText: sameDayName });
        await sameDayCard.getByText(copy.noTable, { exact: true }).waitFor();
        assert.ok(!(await sameDayCard.innerText()).includes(copy.businessDay));
        await page.screenshot({ path: path.join(work, `${lang}-${width}-inbox.png`) });

        await card.click();
        const dialog = page.getByRole('dialog', { name: copy.inboxId, exact: true });
        await dialog.getByRole('heading', { name: copy.inboxRegistered, exact: true }).waitFor();
        await dialog.getByText(copy.states.confirmed, { exact: true }).waitFor();
        await dialog.getByText('BAR11', { exact: true }).waitFor();
        assert.equal(await dialog.locator('details[open]').count(), 1);
        assert.ok((await dialog.innerText()).includes(copy.businessDay));
        await dialog.getByText(linkedText, { exact: true }).waitFor();
        await fit(page, lang + width);
        await page.screenshot({ path: path.join(work, `${lang}-${width}-inbox-detail.png`) });
        await dialog.getByText(copy.original, { exact: true }).click();
        assert.equal(await dialog.getByText(linkedText, { exact: true }).isVisible(), false);
        await dialog.getByText(copy.original, { exact: true }).click();
        await dialog.getByText(linkedText, { exact: true }).waitFor();
        await dialog.getByText(copy.inboxHistory, { exact: true }).click();
        assert.equal(await dialog.locator('details[open]').count(), 2);
        await dialog.getByText(new RegExp(copy.autoRegistered)).waitFor();
        await dialog.getByText(new RegExp(copy.posAutomatic)).waitFor();
        assert.ok(!(await dialog.innerText()).includes(`${copy.staff} #—`));
        await dialog.getByRole('button', { name: copy.inboxReservationDetails, exact: true }).click();
        await page.getByRole('dialog').getByText(inboxBarName, { exact: true }).waitFor();
        assert.equal(await dialog.count(), 0);
        assert.ok(rpcLog.slice(rpcStart).includes('reservation_get_v1'));
        assert.equal(requests.length, 2);
        if (lang === 'ko' && width === 320) {
          await page.getByRole('dialog').getByRole('button', { name: copy.close, exact: true }).click();
          const listPath = '/api/tables/reservations/inbox';
          for (const name of ['7D', '30D', '1D', copy.refresh]) {
            const next = page.waitForResponse(r => new URL(r.url()).pathname === listPath);
            await page.getByRole('button', { name, exact: true }).click();
            assert.equal((await next).status(), 200);
            await card.waitFor();
          }
          assert.equal(requests.filter(url => url === listPath).length, 5);
          assert.equal(rpcLog.slice(rpcStart).filter(fn => fn === 'reservation_inbox_list_v1').length, 5);
          await inquiryCard.click();
          const review = page.getByRole('dialog', { name: copy.inboxId, exact: true });
          await review.getByText(copy.inboxNeedsReview, { exact: true }).waitFor();
          await review.getByRole('button', { name: copy.create, exact: true }).waitFor();
          await review.getByRole('button', { name: copy.close, exact: true }).click();
          let fallbackMode = 'old';
          await page.route('**/api/tables/reservations/inbox?*', async route => {
            const response = await route.fetch();
            const json = await response.json();
            const linked = json.items.find(item => item.reservationIds.includes(inboxBooking.id));
            if (fallbackMode === 'old') delete linked.reservationSummary;
            else linked.reservationSummary.tableIds = ['unmapped'];
            await route.fulfill({ response, json });
          });
          for (const mode of ['old', 'unmapped']) {
            fallbackMode = mode;
            const next = page.waitForResponse(r => new URL(r.url()).pathname === listPath);
            await page.getByRole('button', { name: copy.refresh, exact: true }).click();
            const { items } = await (await next).json();
            const linked = items.find(item => item.reservationIds.includes(inboxBooking.id));
            const fallback = page.getByRole('button').filter({ hasText: `${copy.inboxId} #${linked.id}` });
            await fallback.getByText(copy.inboxNeedsCheck, { exact: true }).waitFor();
            assert.ok(!(await fallback.innerText()).includes(copy.noTable));
          }
        }
        await page.close();
      }
    });
    await t.test('Inbox manual eligibility for abbreviated and incomplete messages', async () => {
      const abbreviated = `예약자: 약식고객, ${today} 20:00, 2명`;
      const incomplete = '예약자: 확인고객, 3명';
      const samples = [
        { text: abbreviated, name: '약식고객', date: today, time: '20:00', party: '2' },
        { text: incomplete, name: '확인고객', date: '', time: '', party: '3' },
        { text: '예약 변경: 오후 8시로' },
        { text: '예약 취소: 기존 예약' },
        { text: abbreviated, duplicate: true },
      ];
      for (const [index, sample] of samples.entries()) {
        const entry = { message_id: `manual-eligibility-${index}`, message_text: sample.text };
        sample.id = (await ingest(db, entry)).inboxId;
        if (sample.duplicate) await ingest(db, entry);
      }
      const page = await session('ko', 'leader', 390), copy = reservationText.ko;
      const writes = [];
      page.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/tables/reservations') writes.push(request);
      });
      await page.getByRole('button', { name: copy.inbox, exact: true }).click();
      for (const sample of samples) {
        const row = page.getByRole('button', { name: new RegExp(`#${sample.id}(?!\\d)`) });
        await row.getByText(copy.inboxNeedsReview, { exact: true }).waitFor();
        await row.click();
        const dialog = page.getByRole('dialog', { name: copy.inboxId, exact: true });
        await dialog.getByText(sample.text, { exact: true }).waitFor();
        if (sample.name) {
          assert.equal(await dialog.getByLabel(copy.name, { exact: true }).inputValue(), sample.name);
          assert.equal(await dialog.getByLabel(copy.visitDay, { exact: true }).inputValue(), sample.date);
          assert.equal(await dialog.getByLabel(copy.time, { exact: true }).inputValue(), sample.time);
          assert.equal(await dialog.getByLabel(copy.party, { exact: true }).inputValue(), sample.party);
          await dialog.getByRole('button', { name: copy.create, exact: true }).waitFor();
          if (!sample.date) {
            await dialog.getByText(copy.inboxCandidateMissing, { exact: true }).waitFor();
            await dialog.getByLabel(copy.visitDay, { exact: true }).fill(today);
            await dialog.getByLabel(copy.time, { exact: true }).fill('20:30');
          }
        } else {
          assert.equal(await dialog.getByRole('button', { name: copy.create, exact: true }).count(), 0);
        }
        await dialog.getByRole('button', { name: copy.close, exact: true }).click();
      }
      await page.getByRole('button', { name: new RegExp(`#${quarantined.inboxId}(?!\\d)`) }).click();
      const quarantinedDialog = page.getByRole('dialog', { name: copy.inboxId, exact: true });
      await quarantinedDialog.getByText(copy.inboxStates.quarantined, { exact: true }).waitFor();
      assert.equal(await quarantinedDialog.getByRole('button', { name: copy.create, exact: true }).count(), 0);
      assert.equal(writes.length, 0);
      await page.close();
    });
    await t.test('reservation tabs show one table spinner until their pending list is ready', async () => {
      for (const lang of ['ko','vi']) {
        const page=await session(lang,'leader',lang==='ko'?320:1280),copy=reservationText[lang];
        const endpoint='/api/tables/reservations';
        const model=await (await page.request.get(origin+endpoint)).json();
        const spinner=page.getByRole('status').filter({hasText:copy.loading});
        const noEmpty=async()=>{
          assert.equal(await page.getByText(copy.todayEmpty,{exact:true}).count(),0);
          assert.equal(await page.getByText(copy.empty,{exact:true}).count(),0);
          assert.equal(await page.getByText(copy.inboxEmpty,{exact:false}).count(),0);
        };
        await page.getByRole('button',{name:copy.detail+' #'+sample.id,exact:true}).waitFor();
        let releaseToday, releaseInbox, releaseSchedule;
        const todayGate=new Promise(resolve=>{releaseToday=resolve;});
        const inboxGate=new Promise(resolve=>{releaseInbox=resolve;});
        const scheduleGate=new Promise(resolve=>{releaseSchedule=resolve;});
        await page.route('**/api/tables/reservations**', async route=>{
          const url=new URL(route.request().url());
          if(url.pathname===endpoint+'/inbox') {
            await inboxGate;
            return route.fulfill({status:200,json:{ok:true,items:[],truncated:false}});
          }
          if(url.pathname!==endpoint) return route.continue();
          if(url.searchParams.has('from')) await scheduleGate;
          else await todayGate;
          return route.fulfill({status:200,json:{...model,items:[]}});
        });
        try {
          const todayRequest=page.waitForRequest(r=>new URL(r.url()).pathname===endpoint);
          await page.getByRole('button',{name:copy.refresh,exact:true}).click();
          await todayRequest;
          await spinner.waitFor();
          assert.equal(await spinner.count(),1);
          await noEmpty();
          const inboxRequest=page.waitForRequest(r=>new URL(r.url()).pathname===endpoint+'/inbox');
          await page.getByRole('button',{name:copy.inbox,exact:true}).click();
          await inboxRequest;
          await spinner.waitFor();
          assert.equal(await spinner.count(),1);
          await noEmpty();
          const todayResponse=page.waitForResponse(r=>new URL(r.url()).pathname===endpoint);
          releaseToday();
          await todayResponse;
          await spinner.waitFor();
          assert.equal(await spinner.count(),1);
          assert.equal(await spinner.locator('[aria-hidden=true]').evaluate(el=>getComputedStyle(el).animationDuration),'0.8s');
          await noEmpty();
          releaseInbox();
          await page.getByText(copy.inboxEmpty,{exact:true}).waitFor();
          assert.equal(await spinner.count(),0);

          const scheduleRequest=page.waitForRequest(r=>new URL(r.url()).searchParams.has('from'));
          await page.getByRole('button',{name:copy.schedule,exact:true}).click();
          await scheduleRequest;
          await spinner.waitFor();
          assert.equal(await spinner.count(),1);
          await noEmpty();
          await page.screenshot({path:path.join(work,`${lang}-schedule-loading.png`)});
          releaseSchedule();
          await page.getByText(copy.empty,{exact:true}).waitFor();
          assert.equal(await spinner.count(),0);
        } finally {
          releaseToday();releaseInbox();releaseSchedule();
          await page.close();
        }
      }
    });
    await t.test('loading, empty list, recoverable error and calendar/list filters render in KO and VI',async()=>{
      for(const lang of ['ko','vi']) {
        const page=await session(lang);const copy=reservationText[lang];
        const real=await page.request.get(origin+'/api/tables/reservations');const model=await real.json();
        const empty=async route=>{await new Promise(resolve=>setTimeout(resolve,200));await route.fulfill({json:{...model,items:[]}});};
        await page.route('**/api/tables/reservations',empty);
        await page.getByRole('button',{name:copy.refresh,exact:true}).click();
        await page.getByRole('status').filter({hasText:copy.loading}).waitFor();
        await page.getByText(copy.todayEmpty,{exact:true}).waitFor();await page.unroute('**/api/tables/reservations',empty);
        const failed=route=>route.fulfill({status:503,json:{ok:false,code:'unavailable'}});
        await page.route('**/api/tables/reservations',failed);
        await page.getByRole('button',{name:copy.refresh,exact:true}).click();
        await page.getByRole('alert').filter({hasText:copy.unavailable}).waitFor();await page.unroute('**/api/tables/reservations',failed);
        await page.getByRole('button',{name:copy.retry,exact:true}).click();
        await page.getByRole('button',{name:copy.detail+' #'+sample.id,exact:true}).waitFor();
        await page.getByRole('button',{name:copy.schedule,exact:true}).click();
        await page.locator(`button[aria-label^="${today} ·"]`).click();
        await page.getByRole('button',{name:copy.clearDay,exact:true}).waitFor();
        await page.getByRole('button',{name:copy.list,exact:true}).click();
        await page.locator('select').selectOption('cancelled');
        await page.getByText(copy.empty,{exact:true}).waitFor();await page.close();
      }
    });
    await t.test('Staff KO/VI minimum UI, Inbox denial, full-contact denial, confirmation and revocation of an active session',async()=>{
      const pending=await create(db,{reservedAt:`${today}T21:00:00+07:00`});
      for(const lang of ['ko','vi']) {
        const page=await session(lang,'staff',320);const copy=reservationText[lang];
        assert.ok(await page.getByRole('button',{name:copy.create,exact:true}).isDisabled());
        assert.ok(!(await page.locator('body').innerText()).includes('SYNTHETIC PRIVATE'));
        await page.getByRole('button',{name:copy.inbox,exact:true}).click();await page.getByText(copy.denied,{exact:true}).waitFor();
        const forbidden=await page.request.get(origin+`/api/tables/reservations/${pending.id}?reveal=1`);assert.equal(forbidden.status(),403);
        await page.getByRole('button',{name:copy.today,exact:true}).click();
        await page.getByRole('button',{name:copy.detail+' #'+pending.id,exact:true}).click();
        await page.getByRole('dialog').getByText(copy.fullHistory,{exact:true}).click();
        await page.getByRole('dialog').getByRole('heading',{name:copy.history,exact:true}).waitFor();
        assert.equal(await page.getByRole('dialog').getByRole('button',{name:copy.edit,exact:true}).count(),0);
        await fit(page,'staff-'+lang);await page.screenshot({path:path.join(work,`staff-${lang}-320.png`),fullPage:true});
        if(lang==='vi') {
          await page.getByRole('dialog').getByRole('button',{name:copy.confirm,exact:true}).click();
          await page.getByRole('dialog').getByText(copy.states.confirmed,{exact:true}).first().waitFor();
          await db.exec('update public.users set app_login_enabled=false where id=5');
          await page.reload();await page.waitForURL('**/login');
        }
        await page.close();
      }
      assert.equal((await queryRows(db,'select confirmed_by::int actor from reservation_private.reservations where id=$1',[pending.id]))[0].actor,5);
    });
    assert.deepEqual(errors,[],'no browser exceptions');
    writeFileSync(path.join(work,'browser-rpc-evidence.json'),JSON.stringify({transport:'127.0.0.1 isolated PGlite',rpcCalls:rpcLog,exceptions:errors},null,2));
  } finally {
    for(const context of contexts)await context.close().catch(()=>{});await browser?.close();
    if(server && server.exitCode===null)server.kill();
    if(descriptor!==undefined)closeSync(descriptor);
    await new Promise(resolve=>transport.close(resolve));await queue;await db.close();
    if(oldSecret===undefined)delete process.env.BABA_SESSION_SECRET;else process.env.BABA_SESSION_SECRET=oldSecret;
    if(oldTemp===undefined)delete process.env.TEMP;else process.env.TEMP=oldTemp;
    if(oldTmp===undefined)delete process.env.TMP;else process.env.TMP=oldTmp;
  }
});
