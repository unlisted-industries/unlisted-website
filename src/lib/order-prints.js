import { all } from './db.js';
import { orderNo } from './order-number.js';
import { StoreError } from './http.js';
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
  ready.add(db);
}

export const validIds = (ids) => [...new Set(ids.map(String))].filter((id) => /^[0-9a-f]{32}$/.test(id)).slice(0, 50);

export async function printStatus(db, ids) {
  await ensurePrints(db);
  const valid = validIds(ids);
  if (!valid.length) return {};
  await ensureBostaOrders(db);
  const marks = valid.map(() => '?').join(',');
  const rows = await all(db.prepare(`SELECT order_id, count, last_at FROM order_prints WHERE order_id IN (${marks})`).bind(...valid));
  // Labels printed from Bosta's own dashboard count too.
  const bosta = await all(db.prepare(`SELECT order_id, raw FROM order_bosta WHERE state='booked' AND order_id IN (${marks})`).bind(...valid));
  const status = Object.fromEntries(rows.map((row) => [row.order_id, { count: row.count, last: row.last_at }]));
  for (const row of bosta) {
    let d = null; try { d = JSON.parse(row.raw || 'null'); } catch {}
    const at = Date.parse(d?.latestAWBPrintDate ?? '');
    if (!at) continue;
    const mine = status[row.order_id];
    const count = Math.max(Number(d.awbPrintCount) || 1, mine?.count ?? 0);
    status[row.order_id] = { count, last: Math.max(Math.floor(at / 1000), mine?.last ?? 0) };
  }
  const stuck = await all(db.prepare(`SELECT order_id, stuck_at FROM order_packing WHERE order_id IN (${marks})`).bind(...valid));
  for (const row of stuck) status[row.order_id] = { count: 0, last: 0, ...status[row.order_id], stuck: row.stuck_at };
  return status;
}

// Ticked when the label is stuck on the parcel; unticked to undo.
export async function markStuck(db, id, on) {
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
  if (!valid.length) return {};
  const known = await all(db.prepare(`SELECT id FROM orders WHERE id IN (${valid.map(() => '?').join(',')})`).bind(...valid));
  if (known.length) await db.batch(known.map(({ id }) => db.prepare(`INSERT INTO order_prints (order_id, count) VALUES (?, 1)
    ON CONFLICT(order_id) DO UPDATE SET count = count + 1, last_at = unixepoch()`).bind(id)));
  return printStatus(db, valid);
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
  await ensureBostaOrders(env.DB);
  if (!/^[0-9a-f]{32}$/.test(String(id))) throw new StoreError('Order was not found.', 404);
  const row = await env.DB.prepare(`SELECT o.id, o.number, b.tracking, b.provider_id FROM orders o
    LEFT JOIN order_bosta b ON b.order_id=o.id AND b.state='booked' WHERE o.id=?`).bind(id).first();
  if (!row) throw new StoreError('Order was not found.', 404);
  const number = orderNo(row);
  if (!row.tracking) throw new StoreError(number + ' is not sent to Bosta yet. Send it to Bosta first.');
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
