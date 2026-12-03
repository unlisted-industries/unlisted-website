import {stockPlan} from './stock-plan-math.js';
const f=document.querySelector('[data-stock-plan]');
if(f){
 const out=document.querySelector('[data-stock-results]'),body=document.querySelector('[data-stock-scenarios]'),cpaOut=f.querySelector('[data-cpa-value]');
 const defaults=JSON.parse(f.dataset.defaults);
 const egp=n=>n===null?'—':new Intl.NumberFormat('en-EG',{style:'currency',currency:'EGP',maximumFractionDigits:0}).format(n/100);
 const x=n=>n===null?'—':n.toFixed(2)+'×';
 const names={target:'Target reached',profit:'Making money',even:'Break-even',loss:'Losing money'};
 const fill=()=>{for(const[k,v]of Object.entries(defaults))if(f.elements[k])f.elements[k].value=v;};
 const read=()=>{const n=k=>Number(f.elements[k].value),c=k=>Math.round(n(k)*100);
  return {price:c('price'),batchCost:c('batch'),produced:n('produced'),gifts:n('gifts'),sold:n('sold'),adPurchases:n('ads'),cpa:c('cpa'),shipping:c('shipping'),fees:c('fees'),target:c('target'),budget:c('budget')};};
 const cell=(tr,t)=>{const td=document.createElement('td');td.textContent=t;tr.append(td);};
 function render(){
  cpaOut.textContent=f.elements.cpa.value;
  const sale=Number(f.elements.produced.value)-Number(f.elements.gifts.value);
  f.elements.sold.max=String(Math.max(0,sale));f.elements.ads.max=f.elements.sold.value;
  let v,s;try{if(!f.checkValidity())throw 0;v=read();s=stockPlan(v);}catch(e){out.textContent=typeof e==='object'&&e.message?e.message:'Check the values: units sold ≤ produced − gifts, ad purchases ≤ units sold.';body.replaceChildren();return;}
  const banner=document.createElement('p');banner.className='plan-banner is-'+s.status;
  banner.textContent=`${names[s.status]}: ${egp(s.profit)} profit at ${egp(v.cpa)} CPA`+(s.overBudget?' · over ad budget':'');
  const rows=[['Revenue',egp(s.revenue)],['Ad spend',egp(s.ads)+(v.budget?` / ${egp(v.budget)} budget`:'')],['Order shipping + fees',egp(s.orderCosts)],['Production + packaging',egp(v.batchCost)],['Expected profit',egp(s.profit)],['ROAS (ad sales)',x(s.roas)],['Blended ROAS',x(s.blendedRoas)],['Break-even CPA',s.breakEvenCPA===null?'—':s.breakEvenCPA<0?'Can’t cover costs':egp(s.breakEvenCPA)],['Break-even ROAS',x(s.breakEvenRoas)],['Max CPA for target',s.targetCPA===null?'—':s.targetCPA<0?'Target not reachable':egp(s.targetCPA)],['Budget ÷ ad purchases',egp(s.budgetCPA)],['Organic / ad purchases',`${s.organic} / ${v.adPurchases}`],['Saleable after gifts',String(s.saleable)],['Units to break even',s.breakEvenUnits===null?'Not reachable':String(s.breakEvenUnits)]];
  const dl=document.createElement('dl');for(const[k,val]of rows){const d=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=k;dd.textContent=val;d.append(dt,dd);dl.append(d);}
  out.replaceChildren(banner,dl);
  const points=new Set([0,100,200,300,400,500,v.cpa/100]);
  if(s.breakEvenCPA>0&&s.breakEvenCPA<=50000)points.add(Math.round(s.breakEvenCPA)/100);
  if(s.targetCPA>0&&s.targetCPA<=50000)points.add(Math.round(s.targetCPA)/100);
  body.replaceChildren(...[...points].sort((a,b)=>a-b).map(c=>{const r=stockPlan({...v,cpa:Math.round(c*100)}),tr=document.createElement('tr');if(Math.round(c*100)===v.cpa)tr.className='current';cell(tr,egp(Math.round(c*100)));cell(tr,egp(r.ads));cell(tr,egp(r.profit));cell(tr,names[r.status]);return tr;}));
 }
 fill();render();
 f.addEventListener('input',render);f.addEventListener('submit',e=>e.preventDefault());
 f.querySelector('[data-reset]').addEventListener('click',()=>{fill();render();});
}
