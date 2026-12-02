import assert from "node:assert/strict";
import test from "node:test";
import { buildMenuSales, restoreMenuSalesRawJson } from "../lib/sales/menu-sales.ts";
import { calculateQuyenMenuSalesIncentive } from "../lib/payroll/quyen-menu-sales-incentive.ts";

const receipt = { id: 1, ref_no: "R1", business_date: "2026-11-20", ref_date: null, payment_status: 3, is_canceled: false };
function line(id: number, name: string, category?: string) {
  return { id, receipt_id: 1, ref_detail_id: `l${id}`, parent_ref_detail_id: null,
    business_date: receipt.business_date, payment_status: 3, is_canceled: false,
    item_id: null, item_code: null, item_name: name, quantity: 2, final_amount: 100000,
    is_option: false, ref_detail_type: 3, inventory_item_type: 9, mapping_status: "unmapped",
    is_excluded: false, raw_json: category ? { appCustomItem: { source: "app", salesCategory: category } } : {} };
}

test("3/9 custom sales preserve original names, normalize grouping and keep real options diagnostic", () => {
  const lines = [line(1,"  Special   Dish ","food"), line(2,"special dish","food"),
    line(3,"Special Dish","beverage"), line(4,"Special Dish"),
    { ...line(5,"Special Dish"), item_id:"master", item_code:"C5", ref_detail_type:1, inventory_item_type:1 },
    { ...line(6,"Extra"), ref_detail_type:2, inventory_item_type:2, is_option:true }];
  const sales=buildMenuSales([receipt],lines,[],[]);
  assert.equal(sales.items.length,4);
  const food=sales.items.find(i=>i.isCustom && i.groupType==="food")!;
  assert.equal(food.quantity,4);assert.equal(food.itemName,"  Special   Dish ");
  assert.equal(sales.items.filter(i=>i.isCustom).length,3);
  assert.equal(sales.items.find(i=>i.itemCode==="C5")?.isCustom,false);
  assert.equal(food.categoryKey,"custom-category:food");
  assert.equal(sales.items.find(i=>i.itemCode==="C5")?.categoryKey,"__uncategorized__");
  assert.equal(sales.unlinkedOptionCount,1);
  assert.equal(sales.totalItemAmount+sales.unlinkedOptionAmount,600000);
  assert.equal(sales.groups.find(g=>g.key==="drink")?.amount,100000);
  assert.equal(sales.groups.find(g=>g.key==="uncategorized")?.amount,200000);
});

test("custom categories cannot override a named master category's configured group or filter key",()=>{
  const lines=[line(1,"Direct","food"),{...line(2,"Master"),item_code:"C5",ref_detail_type:1,inventory_item_type:1}];
  const sales=buildMenuSales([receipt],lines,[{source:"cukcuk",pos_item_id:null,item_id:null,item_code:"C5",category_name:"음식"}],[{category_name:"음식",group_type:"drink"}]);
  assert.equal(sales.categories.length,2);
  assert.equal(sales.items.find(i=>i.itemCode==="C5")?.categoryKey,"category:음식");
  assert.equal(sales.items.find(i=>i.isCustom)?.categoryKey,"custom-category:food");
});

test("unconfirmed historical custom category remains unclassified, with no name-based master match",()=>{
  const sales=buildMenuSales([receipt],[line(1,"C5")],[{source:"cukcuk",pos_item_id:"C5",item_id:"C5",item_code:"C5",category_name:"Food"}],[{category_name:"Food",group_type:"food"}]);
  assert.equal(sales.items[0].groupType,"uncategorized");
  assert.equal(calculateQuyenMenuSalesIncentive("2026-11",sales.items).totalSalesAmount,0);
});

test("custom incentive exclusion remains explicit even if caller supplies a matching code",()=>{
  const item=buildMenuSales([receipt],[line(1,"C5","food")],[],[]).items[0];
  assert.equal(calculateQuyenMenuSalesIncentive("2026-11",[{...item,itemCode:"C5"}]).totalSalesAmount,0);
});

test("narrow monthly JSON projection restores custom category without changing source data",()=>{
  const restored=restoreMenuSalesRawJson({id:1,raw_app_custom_item:{salesCategory:"beverage"},raw_category_name:"Original"});
  assert.deepEqual(restored.raw_json.appCustomItem,{salesCategory:"beverage"});
  assert.equal(restored.raw_json.CategoryName,"Original");
});

test("narrow projection preserves unusual option aliases instead of making type 3/9 a custom sale",()=>{
  const full={...line(1,"Actual option"),raw_json:{OptionId:"option-1"}};
  const restored=restoreMenuSalesRawJson({...line(1,"Actual option"),raw_option_mixed:"option-1"});
  assert.deepEqual(buildMenuSales([receipt],[restored],[],[]),buildMenuSales([receipt],[full],[],[]));
  assert.equal(buildMenuSales([receipt],[restored],[],[]).unlinkedOptionCount,1);
});
