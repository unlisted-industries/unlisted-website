import { all } from './db.js';
import { orderNo } from './order-number.js';
import { codAmount, ensureBostaOrders } from './bosta-orders.js';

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
  ready.add(db);
}

export const validIds = (ids) => [...new Set(ids.map(String))].filter((id) => /^[0-9a-f]{32}$/.test(id)).slice(0, 50);

export async function printStatus(db, ids) {
  await ensurePrints(db);
  const valid = validIds(ids);
  if (!valid.length) return {};
  const rows = await all(db.prepare(`SELECT order_id, count, last_at FROM order_prints
    WHERE order_id IN (${valid.map(() => '?').join(',')})`).bind(...valid));
  return Object.fromEntries(rows.map((row) => [row.order_id, { count: row.count, last: row.last_at }]));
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
