import {all} from './db.js';
import {ensureExchanges, stateLabels} from './exchanges.js';
import {ensureRma} from './rma.js';
import {rmaStates} from './rma-math.js';

export async function returnRequests(db,{q='',state='all',offset=0,orders}={}) {
  if (orders && !orders.length) return [];
  await Promise.all([ensureRma(db),ensureExchanges(db)]);
  const filter=orders ? 'WHERE order_key IN ('+orders.map(()=>'?').join(',')+')' :
    "WHERE (?='all' OR closed=?) AND (?='' OR instr(lower(order_ref||' '||customer||' '||id||' '||tracking),lower(?))>0)";
  const list=await all(db.prepare(`WITH requests AS (
    SELECT 'rma' AS channel,c.id,CASE WHEN c.source_key LIKE 'shopify:%' THEN 'history:'||substr(c.source_key,9) ELSE substr(c.source_key,9) END AS order_key,
      c.order_reference AS order_ref,c.email AS customer,c.kind,c.state,c.created_at,abs(c.settlement) AS amount,
      coalesce(s.tracking,'') AS tracking,coalesce(s.status,'') AS courier,coalesce(s.provider,'') AS provider,
      (SELECT coalesce(sum(quantity),0) FROM rma_lines WHERE case_id=c.id AND restocked=1) AS restocked,
      c.state IN('completed','declined','cancelled') AS closed
    FROM rma_cases c LEFT JOIN rma_shipments s ON s.case_id=c.id AND s.direction='return'
    UNION ALL
    SELECT 'bosta',x.id,x.order_id,'#'||coalesce(x.order_number,o.number),o.name,x.kind,x.state,x.created_at,x.fee,x.tracking,x.status,'bosta',
      CASE WHEN x.restocked=1 AND json_valid(x.lines) THEN (SELECT coalesce(sum(json_extract(value,'$.quantity')),0) FROM json_each(x.lines)) ELSE 0 END,
      x.state IN('received','cancelled') FROM exchanges x JOIN orders o ON o.id=x.order_id
    UNION ALL
    SELECT 'legacy',r.id,r.order_id,'#'||coalesce(o.number,upper(substr(o.id,1,8))),o.name,r.kind,r.state,r.created_at,r.refund_amount,
      '','','',CASE WHEN f.restocked=1 THEN r.quantity ELSE 0 END,r.state IN('completed','declined','cancelled')
    FROM order_returns r JOIN orders o ON o.id=r.order_id LEFT JOIN finance_return_inventory f ON f.return_id=r.id
  ) SELECT * FROM requests ${filter} ORDER BY created_at DESC,id DESC ${orders?'':'LIMIT 51 OFFSET ?'}`)
    .bind(...(orders || [state,state==='done'?1:0,q,q,offset])));
  return list.map(r=>({...r,
    labelKey:r.tracking && r.provider==='bosta' && !['cancelled','declined'].includes(r.state)
      ? r.channel==='bosta'?'ex-'+r.id:'rma-'+r.id+'-return' : '',
    courierLabel:r.provider==='bosta' && ['Returned to you','Delivered'].includes(r.courier) ? 'Bosta successful · '+r.courier : r.courier,
    href:'/admin/returns?'+({rma:'request',bosta:'exchange',legacy:'return'}[r.channel])+'='+r.id,
    label:r.channel==='bosta' ? r.state==='received'?'Done':stateLabels[r.state] : r.state==='completed'?'Done':rmaStates[r.state][0]}));
}
