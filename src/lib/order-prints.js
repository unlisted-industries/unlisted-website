import { all } from './db.js';
import { orderNo } from './order-number.js';
import { StoreError } from './http.js';
import { ensureExchanges } from './exchanges.js';
import { ensureRma } from './rma.js';
import { bostaReady, codAmount, ensureBostaOrders } from './bosta-orders.js';

// Order label printing. Each successful print is counted per order so the
// dashboard shows which orders already have a label and how many times.
const ready = new WeakSet();
export async function ensurePrints(db) {
  if (ready.has(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS order_prints (
    order_id TEXT PRIMARY KEY REFERENCES orders(id),
    count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
    first_at INTEGER NOT NULL DEFAULT (unixepoch()),
    last_at INTEGER NOT NULL DEFAULT (unixepoch()))`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS order_packing (
    order_id TEXT PRIMARY KEY REFERENCES orders(id),
    stuck_at INTEGER NOT NULL DEFAULT (unixepoch()))`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS return_label_prints (
    shipment_key TEXT NOT NULL, tracking TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0 CHECK(count>=0), last_at INTEGER NOT NULL DEFAULT 0, stuck_at INTEGER,
    PRIMARY KEY(shipment_key,tracking))`).run();
  ready.add(db);
}

export const validIds = (ids) => [...new Set(ids.map(String))].filter((id) => /^[0-9a-f]{32}$/.test(id)).slice(0, 50);

const exchangeKey = /^ex-[0-9a-f]{32}$/;
const rmaKey = /^rma-[0-9a-f]{32}-(?:return|replacement)$/;
const validShipmentIds = ids => [...new Set(ids.map(String))].filter(id=>exchangeKey.test(id)||rmaKey.test(id)).slice(0,50);

async function shipmentLabelRows(db,ids) {
  const valid=validShipmentIds(ids);
  if(!valid.length) return [];
  await Promise.all([ensureExchanges(db),ensureRma(db)]);
  return all(db.prepare(`WITH parcels AS (
    SELECT 'ex-'||x.id AS id, x.order_number AS number, x.tracking,x.provider_id FROM exchanges x
      WHERE x.state IN('booked','received')
    UNION ALL
    SELECT 'rma-'||s.case_id||'-'||s.direction,c.order_reference,s.tracking,s.provider_id FROM rma_shipments s
      JOIN rma_cases c ON c.id=s.case_id WHERE s.provider='bosta' AND c.state NOT IN('cancelled','declined')
  ) SELECT * FROM parcels WHERE tracking<>'' AND id IN (${valid.map(()=>'?').join(',')})`).bind(...valid));
}

async function returnPrintStatus(db,ids) {
  const parcels=await shipmentLabelRows(db,ids);
  if(!parcels.length) return {};
  const rows=await all(db.prepare(`SELECT shipment_key,tracking,count,last_at,stuck_at FROM return_label_prints
    WHERE shipment_key IN (${parcels.map(()=>'?').join(',')})`).bind(...parcels.map(p=>p.id)));
  const byKey=new Map(rows.map(row=>[row.shipment_key+':'+row.tracking,row]));
  return Object.fromEntries(parcels.map(p=>{
    const row=byKey.get(p.id+':'+p.tracking);
    return [p.id,{count:row?.count||0,last:row?.last_at||0,stuck:row?.stuck_at}];
  }));
}

async function changeReturnPrints(db,ids,op,on) {
  await ensurePrints(db);
  const parcels=await shipmentLabelRows(db,ids);
  const update={
    print:`INSERT INTO return_label_prints(shipment_key,tracking,count,last_at) VALUES(?,?,1,unixepoch())
      ON CONFLICT(shipment_key,tracking) DO UPDATE SET count=count+1,last_at=unixepoch()`,
    printed:`INSERT INTO return_label_prints(shipment_key,tracking,count,last_at) VALUES(?,?,?,CASE WHEN ? THEN unixepoch() ELSE 0 END)
      ON CONFLICT(shipment_key,tracking) DO UPDATE SET count=CASE WHEN excluded.count=0 THEN 0 ELSE max(count,1) END,
      last_at=CASE WHEN excluded.count=0 OR count=0 THEN excluded.last_at ELSE last_at END`,
    stuck:`INSERT INTO return_label_prints(shipment_key,tracking,stuck_at) VALUES(?,?,CASE WHEN ? THEN unixepoch() END)
      ON CONFLICT(shipment_key,tracking) DO UPDATE SET stuck_at=excluded.stuck_at`,
  }[op];
  if(parcels.length) await db.batch(parcels.map(({id,tracking})=>db.prepare(update)
    .bind(id,tracking,...(op==='printed'?[Number(on),Number(on)]:op==='stuck'?[Number(on)]:[]))));
  return returnPrintStatus(db,ids);
}

export async function printStatus(db, ids) {
  await ensurePrints(db);
  const valid = validIds(ids);
  const shipmentStatus=await returnPrintStatus(db,ids);
  if (!valid.length) return shipmentStatus;
  await ensureBostaOrders(db);
  const marks = valid.map(() => '?').join(',');
  const rows = await all(db.prepare(`SELECT order_id, count, last_at FROM order_prints WHERE order_id IN (${marks})`).bind(...valid));
  // Only labels the printer confirmed count as printed.
  const status = Object.fromEntries(rows.map((row) => [row.order_id, { count: row.count, last: row.last_at }]));
  const stuck = await all(db.prepare(`SELECT order_id, stuck_at FROM order_packing WHERE order_id IN (${marks})`).bind(...valid));
  for (const row of stuck) status[row.order_id] = { count: 0, last: 0, ...status[row.order_id], stuck: row.stuck_at };
  return {...status,...shipmentStatus};
}

// The owner can tick or untick "Printed" by hand when the automatic status is wrong.
export async function markPrinted(db, id, on) {
  if(exchangeKey.test(id)||rmaKey.test(id)) return changeReturnPrints(db,[id],'printed',on);
  await ensurePrints(db);
  const [valid] = validIds([id]);
  if (!valid) return {};
  if (on) await db.prepare(`INSERT INTO order_prints (order_id, count) SELECT id, 1 FROM orders WHERE id=? ON CONFLICT(order_id) DO NOTHING`).bind(valid).run();
  else await db.prepare('DELETE FROM order_prints WHERE order_id=?').bind(valid).run();
  return printStatus(db, [valid]);
}

// Ticked when the label is stuck on the parcel; unticked to undo.
export async function markStuck(db, id, on) {
  if(exchangeKey.test(id)||rmaKey.test(id)) return changeReturnPrints(db,[id],'stuck',on);
  await ensurePrints(db);
  const [valid] = validIds([id]);
  if (!valid) return {};
  if (on) await db.prepare(`INSERT INTO order_packing (order_id) SELECT id FROM orders WHERE id=? ON CONFLICT(order_id) DO NOTHING`).bind(valid).run();
  else await db.prepare('DELETE FROM order_packing WHERE order_id=?').bind(valid).run();
  return printStatus(db, [valid]);
}

export async function recordPrints(db, ids) {
  await ensurePrints(db);
  const valid = validIds(ids);
  if(validShipmentIds(ids).length) await changeReturnPrints(db,ids,'print');
  if (!valid.length) return printStatus(db,ids);
  const known = await all(db.prepare(`SELECT id FROM orders WHERE id IN (${valid.map(() => '?').join(',')})`).bind(...valid));
  if (known.length) await db.batch(known.map(({ id }) => db.prepare(`INSERT INTO order_prints (order_id, count) VALUES (?, 1)
    ON CONFLICT(order_id) DO UPDATE SET count = count + 1, last_at = unixepoch()`).bind(id)));
  return printStatus(db, ids);
}

// Everything the label needs, in the order the IDs were given.
export async function labelData(db, ids) {
  await ensureBostaOrders(db);
  const valid = validIds(ids);
  if (!valid.length) return [];
  const orders = await all(db.prepare(`SELECT o.*, coalesce((SELECT method FROM order_payment_choices WHERE order_id=o.id), o.payment_method) AS method,
      b.tracking AS bosta_tracking
    FROM orders o LEFT JOIN order_bosta b ON b.order_id=o.id
    WHERE o.id IN (${valid.map(() => '?').join(',')})`).bind(...valid));
  const items = await all(db.prepare(`SELECT order_id, product_title, variant_title, quantity FROM order_items
    WHERE order_id IN (${valid.map(() => '?').join(',')}) ORDER BY product_title, variant_title`).bind(...valid));
  const status = await printStatus(db, valid);
  const byId = new Map(orders.map((o) => [o.id, o]));
  return valid.filter((id) => byId.has(id)).map((id) => {
    const o = byId.get(id);
    return {
      id,
      number: orderNo(o),
      date: o.created_at,
      name: o.name,
      phone: o.phone,
      address: o.address,
      city: o.city,
      governorate: o.shipping_label,
      items: items.filter((item) => item.order_id === id)
        .map((item) => ({ title: item.product_title, size: item.variant_title, quantity: item.quantity })),
      cod: codAmount(o),
      paid: o.payment_status === 'paid',
      method: String(o.method || '').toUpperCase(),
      tracking: o.bosta_tracking || o.tracking || '',
      printed: status[id]?.count ?? 0,
    };
  });
}

const toBase64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s); };

// Bosta answers with a PDF, either raw or as base64 inside JSON ({data}, {data:{awb}}, {awb}).
async function pdfFrom(response) {
  if (!response.ok) return null;
  if (/pdf|octet-stream/i.test(response.headers.get('Content-Type') ?? '')) return toBase64(new Uint8Array(await response.arrayBuffer()));
  const body = await response.json().catch(() => null);
  const value = [body?.data, body?.data?.awb, body?.data?.data, body?.awb, body?.data?.pdf].find((v) => typeof v === 'string' && v.length > 100);
  if (!value) return null;
  const clean = value.replace(/^data:application\/pdf;base64,/, '');
  return atob(clean.slice(0, 8)).startsWith('%PDF') ? clean : null;
}

// Bosta's own airway bill (A6 PDF) for one order already sent to Bosta.
export async function bostaAirwayBill(env, id) {
  if (!bostaReady(env)) throw new StoreError('Bosta is not connected.');
  let row,number;
  if(validShipmentIds([id]).length) {
    [row]=await shipmentLabelRows(env.DB,[id]);
    if(!row) throw new StoreError('Bosta shipment was not found.',404);
    number=String(row.number||'Return').replace(/^#?/,'#');
  } else {
    await ensureBostaOrders(env.DB);
    if (!/^[0-9a-f]{32}$/.test(String(id))) throw new StoreError('Order was not found.', 404);
    row = await env.DB.prepare(`SELECT o.id, o.number, b.tracking, b.provider_id FROM orders o
      LEFT JOIN order_bosta b ON b.order_id=o.id AND b.state='booked' WHERE o.id=?`).bind(id).first();
    if (!row) throw new StoreError('Order was not found.', 404);
    number = orderNo(row);
    if (!row.tracking) throw new StoreError(number + ' is not sent to Bosta yet. Send it to Bosta first.');
  }
  const headers = { Authorization: env.BOSTA_API_KEY };
  const query = new URLSearchParams({ trackingNumbers: row.tracking, requestedAwbType: 'A6', lang: 'ar' });
  const tries = [
    () => fetch('https://app.bosta.co/api/v2/deliveries/mass-awb?' + query, { headers, signal: AbortSignal.timeout(20000) }),
    () => fetch('https://app.bosta.co/api/v2/deliveries/mass-awb', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(query)), signal: AbortSignal.timeout(20000) }),
    ...(row.provider_id ? [() => fetch('https://app.bosta.co/api/v2/deliveries/awb/' + encodeURIComponent(row.provider_id), { headers, signal: AbortSignal.timeout(20000) })] : []),
  ];
  for (const attempt of tries) {
    try { const pdf = await pdfFrom(await attempt()); if (pdf) return { id: row.id, number, tracking: row.tracking, pdf }; } catch {}
  }
  throw new StoreError('Bosta did not send the airway bill for ' + number + '. Try again in a minute.', 502);
}
