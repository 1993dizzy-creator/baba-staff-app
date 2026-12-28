import { NextRequest,NextResponse } from "next/server";
import { canEditClosedBarKeeping,canManageBarKeeping,canReactivateBarKeeping } from "@/lib/bar/permissions";
import { getBarServerActor } from "@/lib/bar/server-auth";
import { isKeepingCloseReason,keepingExpiryDue,keepingStoredDateMayBeDue } from "@/lib/bar/keeping";
import { cleanDate,cleanDateTime,cleanId,cleanPercent,cleanText,cleanVersion,removeKeepingFiles,resolveKeepingLiquor,uploadKeepingFiles,validKeepingZone } from "@/lib/bar/keeping-server";
import { supabaseServer } from "@/lib/supabase/server";
import { KEEPING_NOTIFICATION_TYPE } from "@/lib/notifications/types";
import { scheduleWorkSubject } from "@/lib/notifications/work";
import { KEEPING_REACTIVATE_RPC, parseReactivateActionForm } from "@/lib/bar/keeping-reactivate-request";
type Context={params:Promise<{id:string}>};
const ACTIONS=new Set(["update","update_with_move","use","correct_remaining","move","replace_photo","close","reactivate"]);

export async function POST(request:NextRequest,context:Context){
  let uploaded:{imagePath:string;thumbnailPath:string}|null=null;
  try{const {actor,response}=await getBarServerActor();if(response||!actor)return response;if(!canManageBarKeeping(actor))return forbidden();
    const id=cleanId((await context.params).id);if(!id)return bad("Invalid keeping id");const form=await request.formData();const action=String(form.get("action")??"");if(!ACTIONS.has(action))return bad("Invalid action");
    const {data:current,error:currentError}=await supabaseServer.from("bar_keepings").select("status,image_path,thumbnail_path,zone_code,expires_at,stored_at,liquor_name").eq("id",id).maybeSingle();if(currentError)throw currentError;if(!current)return NextResponse.json({ok:false,error:"Keeping not found"},{status:404});
    if(action==="reactivate"&&!canReactivateBarKeeping(actor))return forbidden();if(current.status==="closed"&&action==="replace_photo"&&!canEditClosedBarKeeping(actor))return forbidden();if(current.status==="closed"&&!new Set(["replace_photo","reactivate"]).has(action))return conflict("Invalid state");
    let version:number;let payload:Record<string,unknown>;let detail:FormDataEntryValue|null;let thumb:FormDataEntryValue|null;let mutationRpc:string=KEEPING_REACTIVATE_RPC;
    if(action==="reactivate"){
      const parsed=await parseReactivateActionForm(form,validKeepingZone);
      if(!parsed.ok){console.warn("[KEEPING_ACTION_VALIDATION]",{keepingId:id,failedField:parsed.field,...parsed.diagnostic});return bad(`REACTIVATE_${fieldCode(parsed.field)}`,`REACTIVATE_${fieldCode(parsed.field)}`);}
      version=parsed.version;payload=parsed.payload;detail=parsed.detail;thumb=parsed.thumbnail;mutationRpc=parsed.rpc;
    }else{
      const cleanedVersion=cleanVersion(form.get("version"));if(!cleanedVersion)return bad("Invalid action", "INVALID_VERSION");version=cleanedVersion;
      let raw:Record<string,unknown>;try{raw=JSON.parse(String(form.get("payload")??"{}"));}catch{return bad("Invalid payload","INVALID_PAYLOAD");}
      const validated=await validate(action,raw,current.zone_code,canEditClosedBarKeeping(actor));if(!validated)return bad("Invalid action data");payload=validated;detail=form.get("image");thumb=form.get("thumbnail");
    }
    const hasFiles=detail instanceof File&&detail.size>0||thumb instanceof File&&thumb.size>0;
    if(hasFiles){if(!(detail instanceof File)||!(thumb instanceof File))return bad("Both image sizes are required");uploaded=await uploadKeepingFiles(detail,thumb);payload.image_path=uploaded.imagePath;payload.thumbnail_path=uploaded.thumbnailPath;}
    if(action==="replace_photo"&&!uploaded)return bad("Photo is required");
    const rpc=action==="update_with_move"?"bar_update_and_move_keeping":mutationRpc;const {data,error}=await supabaseServer.rpc(rpc,{p_id:id,p_expected_version:version,...(action==="update_with_move"?{p_update_payload:payload.update,p_move_payload:payload.move}:{p_action:action,p_payload:payload}),p_actor_user_id:actor.id});if(error)throw error;
    if(data?.status!=="ok"){if(uploaded)await removeKeepingFiles([uploaded.imagePath,uploaded.thumbnailPath],"KEEPING_ACTION_COMPENSATION");if(data?.status==="conflict")return NextResponse.json({ok:false,error:"Another user updated this keeping",code:"VERSION_CONFLICT",version:data.version},{status:409});if(["invalid_state","same_zone"].includes(data?.status))return conflict("Invalid keeping state");return bad("Invalid action data");}
    uploaded=null;if(payload.image_path)await removeKeepingFiles([data.old_image_path,data.old_thumbnail_path],"KEEPING_OLD_PHOTO_CLEANUP");
    if(changesExpiryWork(action,payload,current))scheduleWorkSubject(KEEPING_NOTIFICATION_TYPE,id);
    return NextResponse.json({ok:true,version:data.version});
  }catch(error){if(uploaded)await removeKeepingFiles([uploaded.imagePath,uploaded.thumbnailPath],"KEEPING_ACTION_COMPENSATION");console.error("[KEEPING_ACTION_ERROR]",error);return NextResponse.json({ok:false,error:"Failed to update keeping"},{status:500});}}

/** Only what can change the expiry work of this keeping; a missed case is still marked by the DB and found by the next cron. */
function changesExpiryWork(action:string,payload:Record<string,unknown>,current:{status:string;expires_at:string|null;stored_at:string|null;liquor_name:string}){
  const due=current.status==="active"&&keepingExpiryDue(current.expires_at);
  if(action==="close"||payload.finish===true)return due;
  const next=(action==="update_with_move"?payload.update:payload) as {stored_at?:string;liquor_name?:string};
  if(action==="reactivate")return keepingStoredDateMayBeDue(next.stored_at??current.stored_at);
  if(action!=="update"&&action!=="update_with_move"||current.status!=="active")return false;
  if(next.stored_at!==current.stored_at)return due||keepingStoredDateMayBeDue(next.stored_at);
  return due&&next.liquor_name!==current.liquor_name;
}

async function validate(action:string,raw:Record<string,unknown>,currentZone:string,allowClosed:boolean):Promise<Record<string,unknown>|null>{
  if(action==="update_with_move"){const update=await validate("update",raw,currentZone,allowClosed),move=await validate("move",raw,currentZone,allowClosed);return update&&move?{update,move}:null;}
  if(action==="update"){const customer_name=cleanText(raw.customerName,120,true),customer_contact=cleanText(raw.customerContact,120),customer_identifier=cleanText(raw.customerIdentifier,120),liquor=await resolveKeepingLiquor(raw.liquorSource,raw.inventoryItemId,raw.liquorName),note=cleanText(raw.note,3000),stored_at=cleanDate(raw.storedAt,true);if(customer_name===undefined||customer_contact===undefined||customer_identifier===undefined||!liquor||note===undefined||!stored_at)return null;return{customer_name,customer_contact,customer_identifier,liquor_name:liquor.liquorName,liquor_source:liquor.liquorSource,inventory_item_id:liquor.inventoryItemId,note,stored_at,allow_closed:allowClosed};}
  if(action==="use"){const remaining_percent=cleanPercent(raw.remainingPercent),used_at=cleanDateTime(raw.usedAt),note=cleanText(raw.note,1000);if(remaining_percent===undefined||!used_at||note===undefined)return null;return{remaining_percent,used_at,note,finish:remaining_percent===0&&raw.finish===true};}
  if(action==="correct_remaining"){const remaining_percent=cleanPercent(raw.remainingPercent),note=cleanText(raw.note,1000);return remaining_percent===undefined||note===undefined?null:{remaining_percent,note};}
  if(action==="move"){const zone_code=cleanText(raw.zoneCode,8,true);if(!zone_code||zone_code===currentZone||!await validKeepingZone(zone_code))return null;return{zone_code};}
  if(action==="replace_photo")return{};
  if(action==="close"){const close_reason=raw.closeReason,closed_at=cleanDateTime(raw.closedAt),note=cleanText(raw.note,1000);if(!isKeepingCloseReason(close_reason)||!closed_at||note===undefined)return null;return{close_reason,closed_at,note};}
  return null;
}
const bad=(error:string,code="INVALID_INPUT")=>NextResponse.json({ok:false,error,code},{status:400});const forbidden=()=>NextResponse.json({ok:false,error:"Forbidden"},{status:403});const conflict=(error:string)=>NextResponse.json({ok:false,error,code:"INVALID_STATE"},{status:409});
const fieldCode=(field:string)=>field.replace(/[A-Z]/g,letter=>`_${letter}`).toUpperCase();
