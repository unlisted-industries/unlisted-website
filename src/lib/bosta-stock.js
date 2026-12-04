import { all, initializeTables } from './db.js';
import { bostaFees } from './bosta-sync.js';
import { ensureExchanges } from './exchanges.js';
import { ensureBostaOrders } from './bosta-orders.js';
import { ensureRma } from './rma.js';

const ensureWalletLinks=initializeTables(`CREATE TABLE IF NOT EXISTS bosta_wallet_statement_parcels (
  transaction_id TEXT NOT NULL REFERENCES bosta_wallet_statement(transaction_id),
  tracking TEXT NOT NULL,
  transfer_ref TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(transaction_id,tracking))`);

export async function bostaStockTotals(db,products) {
  await Promise.all([ensureExchanges(db),ensureBostaOrders(db),ensureRma(db)]);
  await ensureWalletLinks(db);
  const [cycles,lines]=await Promise.all([
    bostaFees(db),
    all(db.prepare(`WITH parcel_items AS (
      SELECT b.tracking,'website' source,i.order_id,i.variant_id line_key,i.variant_id,i.price*i.quantity AS value
      FROM order_bosta b JOIN order_items i ON i.order_id=b.order_id WHERE b.state='booked'
      UNION ALL
      SELECT x.tracking,'website',x.order_id,json_extract(l.value,'$.variant_id'),json_extract(l.value,'$.variant_id'),
        json_extract(l.value,'$.price')*json_extract(l.value,'$.quantity')
      FROM exchanges x,json_each(CASE WHEN json_valid(x.lines) THEN x.lines ELSE '[]' END) l WHERE x.tracking<>''
      UNION ALL
      SELECT s.tracking,substr(c.source_key,1,7),substr(c.source_key,9),l.line_key,
        CASE WHEN s.direction='replacement' THEN l.replacement_id ELSE l.variant_id END,
        CASE WHEN s.direction='replacement' THEN l.replacement_price*l.quantity ELSE l.value END
      FROM rma_shipments s JOIN rma_cases c ON c.id=s.case_id JOIN rma_lines l ON l.case_id=c.id
      WHERE s.provider='bosta' AND s.tracking<>''
    ) SELECT i.*,v.product_id,a.project_id FROM parcel_items i LEFT JOIN variants v ON v.id=i.variant_id
      LEFT JOIN ops_allocations a ON a.source=i.source AND a.order_id=i.order_id AND a.line_key=i.line_key
      ORDER BY i.tracking,i.line_key`)),
  ]);
  const projectsByProduct=Map.groupBy(products.filter(p=>p.product_id),p=>p.product_id);
  const byTracking=Map.groupBy(lines,l=>l.tracking);
  const [receipts,pickups]=await Promise.all([
    all(db.prepare("SELECT transaction_id,-amount AS amount FROM bosta_wallet_statement WHERE category='Cash-out' AND amount<=0")),
    all(db.prepare(`SELECT s.transaction_id,-s.amount AS fee,p.tracking,p.transfer_ref FROM bosta_wallet_statement s
      JOIN bosta_wallet_statement_parcels p ON p.transaction_id=s.transaction_id
      WHERE s.category='Pickup Fees' AND s.amount<0 ORDER BY p.tracking`)),
  ]);
  const receiptAmounts=new Map(receipts.map(r=>[r.transaction_id,r.amount]));
  const totals=new Map(), settlements=new Map(), adjustments=new Map();
  function report(project) {
    if(!totals.has(project)) totals.set(project,{collected:0,fees:0,pickupFees:0,net:0,transferred:0,awaiting:0,receiptPending:0,traces:new Set()});
    return totals.get(project);
  }
  function allocateParcel(tracking,fn) {
    const items=byTracking.get(tracking)||[];
    const weights=new Map();
    for(const l of items) {
      const matches=new Set((projectsByProduct.get(l.product_id)||[]).map(p=>p.project_id));
      const project=l.project_id||(matches.size===1?[...matches][0]:null);
      weights.set(project,(weights.get(project)||0)+(l.value>0?l.value:1));
    }
    if(!weights.size) weights.set(null,1);
    const total=[...weights.values()].reduce((a,b)=>a+b,0);
    let preceding=0;
    for(const [project,weight] of weights) {
      const share=amount=>Math.floor(amount*(preceding+weight)/total)-Math.floor(amount*preceding/total);
      fn(project,share);
      preceding+=weight;
    }
  }
  const seen=new Set();
  for(const c of cycles) {
    if(seen.has(c.cycle_id)) continue;
    seen.add(c.cycle_id);
    allocateParcel(c.tracking,(project,share)=>{
      if(project) {
        const figures=report(project);
        figures.collected+=share(c.collected);
        figures.fees+=share(c.fees);
        figures.net+=share(c.net);
        if(!c.transfer_ref) figures.awaiting+=share(c.net);
        figures.traces.add(c.tracking);
      }
      if(c.transfer_ref) {
        const distribution=settlements.get(c.transfer_ref)||new Map();
        distribution.set(project,(distribution.get(project)||0)+share(c.net));
        settlements.set(c.transfer_ref,distribution);
      }
    });
  }
  for(const pickupsForFee of Map.groupBy(pickups,p=>p.transaction_id).values()) {
    const count=pickupsForFee.length;
    for(const [i,p] of pickupsForFee.entries()) {
      const fee=Math.floor(p.fee*(i+1)/count)-Math.floor(p.fee*i/count);
      allocateParcel(p.tracking,(project,share)=>{
        const amount=share(fee);
        if(p.transfer_ref) {
          const distribution=adjustments.get(p.transfer_ref)||new Map();
          distribution.set(project,(distribution.get(project)||0)+amount);
          adjustments.set(p.transfer_ref,distribution);
        }
        if(!project) return;
        const figures=report(project);
        figures.fees+=amount;
        figures.pickupFees+=amount;
        figures.net-=amount;
        figures.traces.add(p.tracking);
      });
    }
  }
  for(const [reference,distribution] of settlements) {
    const receipt=receiptAmounts.get(reference);
    const reconciled=new Map(distribution);
    for(const [project,fee] of adjustments.get(reference)||[]) {
      reconciled.set(project,(reconciled.get(project)||0)-fee);
    }
    const expected=[...reconciled.values()].reduce((sum,amount)=>sum+amount,0);
    for(const [project,amount] of reconciled) {
      if(!project) continue;
      const figures=report(project);
      if(receipt===expected) figures.transferred+=amount;
      else figures.receiptPending+=amount;
    }
  }
  return totals;
}
