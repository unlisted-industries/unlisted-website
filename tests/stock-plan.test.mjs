import assert from 'node:assert/strict';
import {test} from 'node:test';
import {stockPlan} from '../public/admin/stock-plan-math.js';
const base={price:80000,batchCost:3536000,produced:84,gifts:10,sold:74,adPurchases:74,shipping:2000,target:1000000,budget:800000};
test('Stock 3 example matches the plan',()=>{
 const s=stockPlan({...base,cpa:Math.round(800000/74)});
 assert.equal(s.revenue,5920000);assert.equal(s.orderCosts,148000);assert.equal(s.saleable,74);
 assert.ok(Math.abs(s.profit-1436000)<100);assert.equal(s.status,'target');
 assert.equal(Math.round(s.breakEvenCPA/100),302);assert.equal(Math.round(s.targetCPA/100),167);assert.equal(s.breakEvenRoas.toFixed(2),'2.65');
});
test('organic purchases do not carry CPA, and losses are flagged',()=>{
 const s=stockPlan({...base,adPurchases:50,cpa:30000});
 assert.equal(s.organic,24);assert.equal(s.ads,1500000);assert.equal(s.roas,80000/30000);assert.equal(s.overBudget,true);
 assert.equal(stockPlan({...base,cpa:50000}).status,'loss');
 assert.equal(stockPlan({...base,cpa:Math.round(2236000/74)}).status,'even');
});
test('rejects impossible plans',()=>{
 assert.throws(()=>stockPlan({...base,sold:80}));assert.throws(()=>stockPlan({...base,adPurchases:75}));assert.throws(()=>stockPlan({...base,gifts:90}));
});
