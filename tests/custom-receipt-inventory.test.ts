import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { isCustomReceiptLine, normalizeCustomItemName, getCustomSalesCategory } from "../lib/sales/custom-receipt-line.ts";
import { resolveCustomInventoryBaseline } from "../lib/sales/custom-inventory-baseline.ts";
import { getReceiptContentFingerprintCanonical, RECEIPT_CONTENT_FINGERPRINT_VERSION } from "../lib/sales/inventory-deduction-fingerprint-core.ts";
import { hasInventoryAffectingSalesLineChanged } from "../lib/pos/cukcuk/sales-receipt-inventory-change.ts";

const custom = {ref_detail_type:3,inventory_item_type:9,is_option:false,parent_ref_detail_id:null,item_id:null,item_code:null,raw_json:{}};
const normal = {itemId:"product-1",itemCode:"P1",optionIdentity:null,refDetailId:"line-1",parentRefDetailId:null,quantity:1,isOption:false,isExcluded:false,isCanceled:false,refDetailType:1,inventoryItemType:1,raw_json:{}};
const customFp = {...normal,itemId:null,itemCode:null,refDetailId:"custom-stable",quantity:2,refDetailType:3,inventoryItemType:9};
const input = {receiptId:10,refId:"receipt-10",source:"cukcuk",paymentStatus:3,isCanceled:false,lines:[normal,customFp]};
const snake = (l:typeof normal) => ({item_id:l.itemId,item_code:l.itemCode,ref_detail_id:l.refDetailId,parent_ref_detail_id:l.parentRefDetailId,quantity:l.quantity,is_option:l.isOption,is_excluded:l.isExcluded,is_canceled:l.isCanceled,ref_detail_type:l.refDetailType,inventory_item_type:l.inventoryItemType,raw_json:l.raw_json});
const baseline = {receipt:{id:10,ref_id:"receipt-10",source:"cukcuk",payment_status:3,is_canceled:false},lines:input.lines.map(l=>snake(l as typeof normal))};
const hash = (i:typeof input) => createHash("sha256").update(getReceiptContentFingerprintCanonical(i)).digest("hex");

test("CUSTOM exact contract, omitted identifiers, categories and canonical names",()=>{
 assert.equal(isCustomReceiptLine(custom),true);
 assert.equal(isCustomReceiptLine({ref_detail_type:3,inventory_item_type:9}),true);
 for(const delta of [{ref_detail_type:1},{inventory_item_type:1},{is_option:true},{item_code:"P1"},{item_id:"x"},{parent_ref_detail_id:"p"},{raw_json:{ParentID:"p"}},{raw_json:{InventoryItemAdditionID:"o"}}]) assert.equal(isCustomReceiptLine({...custom,...delta}),false);
 assert.equal(normalizeCustomItemName("  CÀ   Phê "),normalizeCustomItemName("cà phê"));
 assert.equal(getCustomSalesCategory({appCustomItem:{salesCategory:"beverage"}}),"beverage");
 assert.equal(getCustomSalesCategory({appCustomItem:{salesCategory:"drink"}}),null);
});

test("legacy v2 full fingerprint remains sensitive; only independently proven CUSTOM changes are neutral",()=>{
 assert.equal(RECEIPT_CONTENT_FINGERPRINT_VERSION,2);
 const changed={...input,lines:[normal,{...customFp,quantity:7,refDetailId:"custom-new"}]};
 assert.notEqual(hash(input),hash(changed));
 const restored=resolveCustomInventoryBaseline(baseline,changed)!;
 assert.ok(restored);assert.equal(getReceiptContentFingerprintCanonical(restored),getReceiptContentFingerprintCanonical(input));
 assert.ok(resolveCustomInventoryBaseline(baseline,{...input,lines:[normal]}));
 assert.ok(resolveCustomInventoryBaseline({...baseline,lines:[snake(normal)]},input));
 for(const changed of [
  {...input,lines:[{...normal,quantity:2},customFp]}, {...input,source:"manual"},
  {...input,isCanceled:true}, {...input,paymentStatus:4},
  {...input,lines:[normal,{...customFp,itemCode:"P1"}]},
  {...input,lines:[normal,{...customFp,raw_json:{ParentID:"p"}}]},
 ]) assert.equal(resolveCustomInventoryBaseline(baseline,changed),null);
});

test("POS inventory comparison ignores CUSTOM-only quantities but detects type and option transitions",()=>{
 const old={refDetailId:"custom",parentRefDetailId:null,itemId:null,itemCode:null,quantity:1,refDetailType:3,inventoryItemType:9,isOption:false,isExcluded:false,isCanceled:false};
 assert.equal(hasInventoryAffectingSalesLineChanged(old,{...old,quantity:100,refDetailId:"new",isCanceled:true}),false);
 assert.equal(hasInventoryAffectingSalesLineChanged(old,{...old,inventoryItemType:1}),true);
 assert.equal(hasInventoryAffectingSalesLineChanged(old,{...old,rawJson:{ParentID:"p"}}),true);
 for (const key of ["InventoryItemAdditionID", "InventoryItemAdditionId", "AdditionID", "AdditionId", "OptionID", "OptionId", "additionId"]) {
  assert.equal(isCustomReceiptLine({...custom,raw_json:{[key]:"option"}}),false);
  assert.equal(hasInventoryAffectingSalesLineChanged(old,{...old,rawJson:{[key]:"option"}}),true);
 }
 const option={...old,refDetailType:2,isOption:true};
 assert.equal(hasInventoryAffectingSalesLineChanged({...option,rawJson:{OptionID:"a"}},{...option,rawJson:{OptionID:"b"}}),true);
 assert.equal(hasInventoryAffectingSalesLineChanged({...option,rawJson:{OptionID:"a"}},{...option,rawJson:{AdditionID:"a"}}),false);
});
