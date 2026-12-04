import { all } from './db.js';
import { bostaFees } from './bosta-sync.js';
import { ensureExchanges } from './exchanges.js';
import { ensureBostaOrders } from './bosta-orders.js';
import { ensureRma } from './rma.js';

export async function bostaStockTotals(db,products) {
  await Promise.all([ensureExchanges(db),ensureBostaOrders(db),ensureRma(db)]);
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
  const totals=new Map();
  const seen=new Set();
  for(const c of cycles) {
    if(seen.has(c.cycle_id)) continue;
    seen.add(c.cycle_id);
    const items=byTracking.get(c.tracking)||[];
    const weights=new Map();
    for(const l of items) {
      const matches=new Set((projectsByProduct.get(l.product_id)||[]).map(p=>p.project_id));
      const project=l.project_id||(matches.size===1?[...matches][0]:null);
      weights.set(project,(weights.get(project)||0)+(l.value>0?l.value:1));
    }
    const total=[...weights.values()].reduce((a,b)=>a+b,0);
    let preceding=0;
    for(const [project,weight] of weights) {
      const share=amount=>Math.floor(amount*(preceding+weight)/total)-Math.floor(amount*preceding/total);
      if(project) {
        const amounts=totals.get(project)||{collected:0,fees:0,net:0,transferred:0,traces:new Set()};
        amounts.collected+=share(c.collected);
        amounts.fees+=share(c.fees);
        amounts.net+=share(c.net);
        if(c.transfer_ref) amounts.transferred+=share(c.net);
        amounts.traces.add(c.tracking);
        totals.set(project,amounts);
      }
      preceding+=weight;
    }
  }
  return totals;
}
