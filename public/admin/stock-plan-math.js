// Planning-only math for a production batch. Amounts are in piastres (EGP × 100).
// Nothing here posts expenses, changes stock or records gifts.
export function stockPlan({price,batchCost,produced,gifts=0,sold,adPurchases,cpa=0,shipping=0,fees=0,target=0,budget=0}) {
 const ints=[price,batchCost,produced,gifts,sold,adPurchases,cpa,shipping,fees,target,budget];
 if(!ints.every(Number.isSafeInteger)||ints.some(n=>n<0))throw new Error('Use whole, non-negative values.');
 if(gifts>produced)throw new Error('PR gifts cannot exceed produced pieces.');
 const saleable=produced-gifts;
 if(sold>saleable)throw new Error('Units sold cannot exceed saleable pieces.');
 if(adPurchases>sold)throw new Error('Ad purchases cannot exceed units sold.');
 const organic=sold-adPurchases,revenue=price*sold,orderCosts=(shipping+fees)*sold,ads=cpa*adPurchases;
 const beforeAds=revenue-batchCost-orderCosts,profit=beforeAds-ads,adRevenue=price*adPurchases;
 const breakEvenCPA=adPurchases?beforeAds/adPurchases:null,targetCPA=adPurchases?(beforeAds-target)/adPurchases:null;
 // Units (same organic/ad mix) needed to cover the batch at this CPA.
 const share=sold?adPurchases/sold:1,margin=price-shipping-fees-cpa*share;
 const breakEvenUnits=margin>0?Math.ceil(batchCost/margin):null;
 return {saleable,organic,revenue,orderCosts,ads,profit,adRevenue,
  roas:ads?adRevenue/ads:null,blendedRoas:ads?revenue/ads:null,
  breakEvenCPA,breakEvenRoas:breakEvenCPA>0?price/breakEvenCPA:null,targetCPA,
  budgetCPA:adPurchases&&budget?budget/adPurchases:null,overBudget:budget>0&&ads>budget,
  breakEvenUnits:breakEvenUnits!==null&&breakEvenUnits<=saleable?breakEvenUnits:null,
  status:profit>=target&&target>0?'target':Math.abs(profit)<100?'even':profit>0?'profit':'loss'};
}
