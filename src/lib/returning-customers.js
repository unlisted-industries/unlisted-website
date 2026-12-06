import { all } from './db.js';
import { saleOrder } from './checkout.js';
import { ensurePrCodes } from './pr-codes.js';
import { ensureShopifyImport } from './shopify-import.js';

// Returning customers across website orders and the imported Shopify history.
// A customer is one email address; cancelled and Shopify test orders are left out.
export async function returningCustomers(db) {
  await ensureShopifyImport(db);
  await ensurePrCodes(db);
  const [site, shopify] = await Promise.all([
    all(db.prepare(`SELECT lower(trim(email)) AS email, name, created_at FROM orders WHERE ${saleOrder()}`)),
    all(db.prepare(`SELECT lower(trim(o.email)) AS email, o.created_at, d.data FROM shopify_orders o
      LEFT JOIN shopify_order_details d ON d.source_id=o.source_id WHERE o.cancelled_at IS NULL`)),
  ]);
  const people = new Map();
  const add = (email, name, at) => {
    if (!email) return;
    const p = people.get(email) ?? { email, name: '', orders: 0, first: at, last: at };
    p.orders++; p.name ||= name || '';
    p.first = Math.min(p.first, at); p.last = Math.max(p.last, at);
    people.set(email, p);
  };
  for (const o of site) add(o.email, o.name, o.created_at);
  for (const o of shopify) {
    let raw = {}; try { raw = JSON.parse(o.data || '{}'); } catch {}
    const h = raw.header || raw;
    if (raw.test === true || h.Test === 'true') continue;
    add(o.email, h['Shipping Name'] || h['Billing Name'], o.created_at);
  }
  const list = [...people.values()];
  const returning = list.filter((p) => p.orders > 1).sort((a, b) => b.orders - a.orders || b.last - a.last);
  const orders = list.reduce((n, p) => n + p.orders, 0);
  const repeatOrders = returning.reduce((n, p) => n + p.orders - 1, 0);
  return {
    customers: list.length, returning: returning.length, orders, repeatOrders,
    rate: list.length ? returning.length / list.length : 0,
    repeatShare: orders ? repeatOrders / orders : 0,
    list: returning,
  };
}
