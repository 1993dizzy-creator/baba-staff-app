'use client';
import Link from 'next/link';
import { useCallback,useEffect,useRef,useState,type CSSProperties } from 'react';
import { useLanguage } from '@/lib/language-context';
import { salesCloseText } from '@/lib/text/sales-close';
import { ui } from '@/lib/styles/ui';
import { WorkBanner } from '@/components/work-banner/WorkBanner';
import { WorkBannerGroup } from '@/components/work-banner/WorkBannerGroup';
import { readWorkBannerScope,useWorkBannerScope } from '@/lib/auth/work-banner-scope';
import type { PosCloseView } from '@/lib/sales/pos-business-day-close-view';
import type { PosCloseTotals } from '@/lib/sales/pos-business-day-final-policy';
const buckets=['cash','transfer','card','other'] as const;
const money=(amount:number)=>new Intl.NumberFormat('vi-VN',{style:'currency',currency:'VND',maximumFractionDigits:0}).format(amount);
const signed=(amount:number)=>(amount>0?'+':'')+money(amount);
export default function PosBusinessDayClosePanel({businessDate,refreshKey,onClosed,onBusyChange,onSelectBusinessDate,onLiveChange,disabled=false}:{businessDate:string;refreshKey:number;onClosed:()=>Promise<void>;onBusyChange:(busy:boolean)=>void;onSelectBusinessDate?:(date:string)=>void;onLiveChange?:(live:boolean)=>void;disabled?:boolean}){
 const {lang}=useLanguage(),t=salesCloseText[lang];
 const [statusRead,setStatusRead]=useState<{scope:string|null; view:PosCloseView|null; accessError?:'forbidden'|'relogin'}|null>(null);
 const [loading,setLoading]=useState(true),[busy,setBusy]=useState(false);
 const [resultMessage,setResultMessage]=useState<{scope:string|null; code:string}>();
 const [confirm,setConfirm]=useState<string|false>(false),[confirmInitialClose,setConfirmInitialClose]=useState<string|false>(false);
 const [statusSkew,setStatusSkew]=useState(0);
 const scope=useWorkBannerScope();
 const [stateScope,setStateScope]=useState(scope);
 if(stateScope!==scope){
  setStateScope(scope);setStatusRead(null);setResultMessage(undefined);
  setConfirm(false);setConfirmInitialClose(false);setLoading(scope!==null);
 }
 const readRequest=useRef<AbortController|null>(null);
 const closing=useRef(false);
 const scopedRead=scope!==null&&statusRead?.scope===scope?statusRead:null;
 const status=scopedRead?.view??null;
 const message=scope!==null&&resultMessage?.scope===scope?resultMessage.code:'';
 const load=useCallback(async(clearMessage=false)=>{
  if(scope===null||readWorkBannerScope()!==scope)return;
  readRequest.current?.abort();
  const controller=new AbortController();
  readRequest.current=controller;
  const {signal}=controller;
  const current=()=>!signal.aborted&&readWorkBannerScope()===scope;
  if(clearMessage)setResultMessage(undefined);
  try{
   const response=await fetch('/api/admin/sales/close-status?businessDate='+encodeURIComponent(businessDate),{cache:'no-store',signal});
   if(response.status===401||response.status===403){
    if(current())setStatusRead({scope,view:null,accessError:response.status===403?'forbidden':'relogin'});
    return;
   }
   const result=await response.json();if(!response.ok||!result.ok)throw Error('status_failed');
   if(current()){setStatusRead({scope,view:result});const server=Date.parse(result.serverNow);setStatusSkew(Number.isFinite(server)?Date.now()-server:0);}
  }catch{if(current())setStatusRead({scope,view:null});}
  finally{if(current())setLoading(false);}
 },[businessDate,scope]);
 useEffect(()=>{void load(true);return()=>readRequest.current?.abort();},[load,refreshKey]);
 // Unclosed current day: re-read the server status at the next boundary (open time, 00:00 manual close,
 // 03:00 business-day cutoff) so the state changes without a page reload. The browser clock only
 // schedules the re-read (offset by the server clock); the server decides the phase and canClose.
 const phase=status?.businessPhase;
 useEffect(()=>{
  if(!status||!['before_open','open','closeable','hours_unavailable'].includes(phase??''))return;
  const serverNow=Date.now()-statusSkew;
  const next=[status.openAt,status.manualCloseAt,status.finalSync?.cutoffAt].map(v=>v?Date.parse(v):NaN)
   .filter(v=>Number.isFinite(v)&&v>serverNow).sort((a,b)=>a-b)[0];
  if(next===undefined)return;
  const timer=setTimeout(()=>{void load();},Math.min(Math.max(next-serverNow+1000,5000),2147483647));
  return()=>clearTimeout(timer);
 },[status,phase,statusSkew,load]);
 const live=!loading&&!!status&&(phase==='open'||phase==='closeable');
 useEffect(()=>{onLiveChange?.(live);},[live,onLiveChange]);
 useEffect(()=>()=>onLiveChange?.(false),[onLiveChange]);
 const errorText=(code:string)=>({card_settlement_locked:t.cardLocked,month_closed:t.monthClosed,forbidden:t.forbidden,
  source_changed_after_close:t.sourceChanged,POS_CLOSE_SOURCE_CHANGED_SINCE_REVIEW:t.sourceChanged,
  POS_CLOSE_BEFORE_CONFIGURED_CLOSE_TIME:t.beforeClose,POS_CLOSE_SYNC_FAILED:t.syncFailed,POS_CLOSE_SOURCE_INVALID:t.sourceInvalid,
  POS_CLOSE_FORBIDDEN:t.forbidden,RELOGIN_REQUIRED:t.relogin,pending_payment:t.pendingBlocked} as Record<string,string>)[code]??t.failed;
 async function close(reclose:boolean){
  if(closing.current||disabled||scope===null||readWorkBannerScope()!==scope||
    (reclose?confirm!==scope||!status?.canReclose:confirmInitialClose!==scope||!status?.canClose))return;
  closing.current=true;
  setBusy(true);onBusyChange(true);setResultMessage(undefined);
  try{
   const response=await fetch('/api/admin/sales/close',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({businessDate,reclose,...(reclose?{expectedSourceFingerprint:status?.currentFingerprint}:{})})});
   const result=await response.json();
   if(readWorkBannerScope()!==scope)return;
   setResultMessage({scope,code:response.ok&&result.ok?(result.status==='already_closed'?'unchanged':'done'):(result.code??result.status)});
   setConfirm(false);setConfirmInitialClose(false);await Promise.all([load(),onClosed()]);
  }catch{if(readWorkBannerScope()===scope)setResultMessage({scope,code:'POS_CLOSE_FAILED'});}
  finally{closing.current=false;setBusy(false);onBusyChange(false);}
 }
 const check=status?.latestFinalCheck;
 const pending=status?.pendingPayments;
 const otherHoldDates=(status?.pendingHoldDates??[]).filter(date=>date!==businessDate);
 const receiptsHref='/admin/sales/receipts?businessDate='+encodeURIComponent(businessDate);
 const reason=status?.closeEligibilityReason;
 const eligibility=reason==='month_closed'?t.monthClosed:reason==='future_business_date'?t.future
  :reason==='configured_close_time_unavailable'?t.settings:['configured_close_time','manual_close_time'].includes(reason??'')?t.beforeClose:reason==='forbidden'?t.forbidden:'';
 const stamp=(value:string)=>new Intl.DateTimeFormat(lang==='ko'?'ko-KR':'vi-VN',{timeZone:'Asia/Ho_Chi_Minh',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(new Date(value));
 function deltaRows(delta:PosCloseTotals){return <div style={grid}>{buckets.map(bucket=><div key={bucket}><span>{t[bucket]}</span><strong style={amount}>{signed(Number(delta[bucket]))}</strong></div>)}</div>;}
 const closeMeta=status?.latestClose
  ? `${status.latestClose.method==='automatic'?t.automatic:t.manual} · ${status.latestClose.method==='automatic'?'':`${status.latestClose.closedBy} · `}${stamp(status.latestClose.closedAt)}`
  : '';
 const checkTitle=!status?.latestClose?'':!check?(status.finalCheckPending?t.pending:''):check.result==='verified_unchanged'?''
  :check.result==='metadata_changed_only'?t.metadata:check.result==='financial_drift'?t.drift:t.checkFailed;
 const checkDescription=!check||check.result==='verified_unchanged'||check.result==='financial_drift'?undefined
  :check.result==='metadata_changed_only'?t.metadataDetail:check.result==='sync_failed'?t.syncFailed
  :check.result==='month_closed'?t.monthClosed:t.sourceInvalid;
 const day=<time data-work-detail='meta' dateTime={businessDate}>{businessDate}</time>;
 const difference=(delta:number|null|undefined)=><dl data-work-detail='metrics'>
  <div><dt>{t.difference}</dt><dd>{delta==null?(lang==='vi'?'Chưa xác minh':'미확인'):signed(delta)}</dd></div>
 </dl>;
 return <div style={compact} aria-busy={busy||loading}>
  {loading?<p style={muted}>{t.loading}</p>:!status?(scopedRead?<WorkBanner lang={lang} kind='failure'
    title={scopedRead.accessError?t[scopedRead.accessError]:t.statusUnavailable} />:null):<>
   {!status.latestClose?<>
    {phase==='open'
     // Open, before 00:00: a status pill only; closing is not possible yet.
     ?<div role='status' data-testid='pos-close-open' style={openStatus}>{t.open}</div>
     :phase==='closeable'
     // After 00:00: the same pill becomes the close action, enabled only when the server allows it.
     ?<button data-testid='pos-close-open-closeable' style={{...openStatus,cursor:status.canClose&&!busy&&!disabled?'pointer':'default',opacity:status.canClose&&!busy&&!disabled?1:0.5}}
       disabled={!status.canClose||busy||disabled} onClick={()=>setConfirmInitialClose(scope??false)}>{busy?t.working:t.openCloseNow}</button>
     :<button style={{...closeButton,opacity:status.canClose&&!busy&&!disabled?1:0.5}} disabled={!status.canClose||busy||disabled} onClick={()=>setConfirmInitialClose(scope??false)}>{busy?t.working:t.close}</button>}
    {eligibility?<p style={reason==='manual_close_time'?closeTimeText:muted}>{eligibility}</p>:null}
   </>:status.canReclose?
    <button style={closeButton} disabled={busy||disabled} onClick={()=>setConfirm(scope??false)}>{busy?t.working:t.recloseReview}</button>
    :<div role='status' style={closedStatus}>✓ {t.closed}</div>}
   {closeMeta?<p style={closeTimeText}>{closeMeta}</p>:null}
   <WorkBannerGroup key={`${scope}:${businessDate}`} lang={lang} items={[
    ['closeable','past','closed'].includes(phase??'')&&pending&&{id:'pending-payment',kind:'pending',title:t.pendingTitle,
      count:pending.count,countSuffix:t.pendingCount,description:t.pendingSummary,details:day,
      sideAction:<Link prefetch={false} href={receiptsHref}>{t.pendingGo}</Link>},
    otherHoldDates.length>0&&{id:'held-days',kind:'pending',title:t.holdTitle,description:t.holdSummary,
      details:<div data-work-detail='actions'>{otherHoldDates.map(date=><button key={date} type='button'
        disabled={busy||disabled||!onSelectBusinessDate} onClick={()=>onSelectBusinessDate?.(date)}><time dateTime={date}>{date}</time></button>)}</div>},
    !!checkTitle&&{id:'final-check',kind:!check||check.result==='metadata_changed_only'?'info':'pending',title:checkTitle,description:checkDescription,
      details:check?.result==='financial_drift'?<>{day}{difference(check.totalDelta)}</>:undefined},
    (reason==='source_invalid'||!!status.latestClose&&!status.sourceValid)&&check?.result!=='source_invalid'&&
      {id:'source-invalid',kind:'pending',title:t.sourceReview,description:t.sourceInvalid},
    !!status.latestClose&&status.monthClosed&&check?.result!=='month_closed'&&{id:'month-closed',kind:'info',title:t.monthClosed},
    status.ledgerProjection.status==='mismatch'&&{id:'ledger-mismatch',kind:'pending',title:t.ledgerMismatch},
    status.needsOwnerReview&&{id:'owner-review',kind:'pending',title:t.ownerReview},
    !status.latestClose&&pending?.count===0&&status.pendingHoldDates?.includes(businessDate)&&{id:'hold-resolved',kind:'info',title:t.holdResolved},
    status.drift&&!!status.delta&&Object.values(status.delta).some(value=>value!==0)&&check?.result!=='financial_drift'&&
      {id:'drift',kind:'pending',title:t.drift},
   ]} />
   {confirmInitialClose===scope&&!status.latestClose?<div role='dialog' aria-modal='true' aria-label={t.manualCloseConfirmTitle} style={notice}>
    <strong>{t.manualCloseConfirmTitle}</strong><p style={{margin:'6px 0 0'}}>{t.manualCloseConfirmDetail}</p>
    <div style={{display:'flex',gap:8,marginTop:12}}>
     <button style={ui.subButton} disabled={busy} onClick={()=>setConfirmInitialClose(false)}>{t.cancel}</button>
     <button style={ui.button} disabled={busy||disabled} onClick={()=>void close(false)}>{busy?t.working:t.proceedClose}</button>
    </div>
   </div>:null}
   {confirm===scope&&status.latestClose&&status.currentTotals&&status.delta?<div role='region' aria-label={t.recloseReview} style={notice}>
    <p>{t.confirm}</p><p>{t.closedTotal}: {money(status.latestClose.totals.total)}<br/>{t.current}: {money(status.currentTotals.total)}<br/><strong>{t.difference}: {signed(status.delta.total)}</strong></p>
    {deltaRows(status.delta)}<div style={{display:'flex',gap:8,marginTop:12}}>
     <button style={ui.subButton} disabled={busy} onClick={()=>setConfirm(false)}>{t.cancel}</button>
     <button style={ui.button} disabled={busy||disabled} onClick={()=>void close(true)}>{busy?t.working:t.reclose}</button>
    </div>
   </div>:null}
  </>}
  {message?<WorkBanner lang={lang} kind={message==='done'?'success':message==='unchanged'?'info':'failure'}
    announce={message==='done'||message==='unchanged'?'status':'alert'}
    title={message==='done'?t.done:message==='unchanged'?t.unchanged:errorText(message)} />:null}
 </div>;
}
const compact:CSSProperties={display:'grid',gap:6,minWidth:0};
const closeButton:CSSProperties={...ui.subButton,width:'100%',minHeight:40,padding:'9px 12px',fontSize:13,fontWeight:800,borderRadius:10};
const closedStatus:CSSProperties={minHeight:40,display:'flex',alignItems:'center',justifyContent:'center',padding:'9px 12px',border:'1px solid #d1d5db',borderRadius:10,background:'#fff',color:'#166534',fontSize:13,fontWeight:800};
const grid:CSSProperties={display:'grid',gridTemplateColumns:'repeat(2,minmax(0,1fr))',gap:12,margin:'14px 0',fontSize:13};
const amount:CSSProperties={display:'block',marginTop:4,overflowWrap:'anywhere'};
const muted:CSSProperties={margin:0,fontSize:11,color:'#6b7280',lineHeight:1.45,overflowWrap:'anywhere'};
// Close-time sub text (before close: when closing opens; after close: method · actor · time) is right aligned.
const closeTimeText:CSSProperties={...muted,textAlign:'right'};
const openStatus:CSSProperties={...closeButton,display:'flex',alignItems:'center',justifyContent:'center',border:'1px solid #166534',background:'#166534',color:'#fff',opacity:1};
const notice:CSSProperties={borderRadius:12,padding:12,margin:'12px 0',fontSize:13,lineHeight:1.5,background:'#f3f4f6'};
