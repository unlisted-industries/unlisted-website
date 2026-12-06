import { all, makeToken, statements } from './db.js';
import { quantityValue, StoreError, textValue } from './http.js';
import { placeOrder, quote } from './checkout.js';
import { ensurePrCodes } from './pr-codes.js';
import { ensureOffers } from './offer-schema.js';
import { autoSendOrders, bostaStatuses } from './bosta-orders.js';
import { deliverOrderNotifications } from './order-notifications.js';
import { ensureFinance } from './finance-schema.js';

// Orders the owner types in by hand (WhatsApp, Instagram, PR gifts).
// They go through the same checkout rules as a website order, so stock, order numbers,
// notifications and the Bosta booking all work the same way.
// A PR order is free, delivery included: it is booked as cash on delivery with nothing to collect.

export const maxLines = 6;

function items(form) {
  const variants = form.getAll('variant_id');
  const quantities = form.getAll('quantity');
  const lines = new Map();
  variants.forEach((value, i) => {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id) return;
    if (!/^[\w-]{1,64}$/.test(id)) throw new StoreError('Choose a product from the list.');
    lines.set(id, (lines.get(id) ?? 0) + quantityValue(quantities[i] || '1', 1, 25));
  });
  if (!lines.size) throw new StoreError('Add at least one product.');
  if (lines.size > maxLines) throw new StoreError('Add at most ' + maxLines + ' products.');
  return [...lines];
}

// The owner's address with a tag, so each customer stays separate in Customers
// and the receipt-style emails come back to the store.
function fallbackEmail(env, phone) {
  const owner = (env.ADMIN_EMAILS ?? '').split(',').map((v) => v.trim().toLowerCase()).find(Boolean) ?? 'orders@unlisted-shop.com';
  const [local, domain] = owner.split('@');
  return local + '+' + phone.replace(/\D/g, '') + '@' + domain;
}

export function manualInput(env, form) {
  const phone = textValue(form, 'phone', 24);
  if (!/^\+?[\d ()-]{8,24}$/.test(phone) || phone.replace(/\D/g, '').length < 8) throw new StoreError('Enter a valid phone number.');
  const street = textValue(form, 'street', 200);
  const building = textValue(form, 'building', 60);
  const apartment = textValue(form, 'apartment', 40, false);
  const email = textValue(form, 'email', 254, false).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new StoreError('Enter a valid email address or leave it empty.');
  return {
    name: textValue(form, 'name', 100),
    email: email || fallbackEmail(env, phone),
    phone,
    address: [street, 'Building ' + building, apartment && 'Apt ' + apartment].filter(Boolean).join(', '),
    street, building, apartment,
    city: textValue(form, 'city', 100, false),
    district: textValue(form, 'district', 40, false),
    governorate: textValue(form, 'governorate', 80),
    coupon: '',
    method: 'cod',
  };
}

// A one-time, hidden PR code pays for the order. The owner never sees or shares it.
async function hiddenPrCode(db, campaign, creator, pieces) {
  await ensurePrCodes(db);
  let code;
  do code = 'PR-' + makeToken(3).toUpperCase().replace(/[01]/g, 'X');
  while (await db.prepare('SELECT 1 FROM discounts WHERE code = ?').bind(code).first());
  await db.batch([
    db.prepare(`INSERT INTO discounts (code, kind, value, min_subtotal, max_uses, ends_at, active)
      VALUES (?, 'percent', 100, 0, 1, unixepoch() + 3600, 1)`).bind(code),
    db.prepare('INSERT INTO pr_codes (code, campaign, creator, max_items) VALUES (?, ?, ?, ?)').bind(code, campaign, creator, Math.min(pieces, 25)),
  ]);
  return code;
}

export async function createManualOrder(env, form, origin) {
  const db = env.DB;
  const pr = form.get('kind') === 'pr';
  const lines = items(form);
  const input = manualInput(env, form);
  const campaign = pr ? textValue(form, 'campaign', 80) : '';
  await ensureFinance(db);
  await ensureOffers(db);

  const cart = makeToken();
  await statements(db, [
    ['INSERT INTO carts (id) VALUES (?)', cart],
    ...lines.map(([variant, quantity]) => [`INSERT INTO cart_items (cart_id, variant_id, quantity)
      SELECT ?, v.id, ? FROM variants v JOIN products p ON p.id = v.product_id
      WHERE v.id = ? AND v.active = 1 AND p.status = 'active'`, cart, quantity, variant]),
    ['UPDATE carts SET version = version + 1, updated_at = unixepoch() WHERE id = ?', cart],
  ]);
  const added = await db.prepare('SELECT count(*) AS n FROM cart_items WHERE cart_id = ?').bind(cart).first('n');
  if (added !== lines.length) throw new StoreError('A product you chose is no longer available.');

  const pieces = lines.reduce((n, [, q]) => n + q, 0);
  if (pr) input.coupon = await hiddenPrCode(db, campaign, input.name, pieces);
  const totals = await quote(db, cart, input.governorate, input.coupon);
  if (pr && totals.total !== 0) throw new StoreError('The PR order could not be made free. Try again.');
  const { order } = await placeOrder(db, {
    id: cart, key: makeToken(), input, expected: { version: totals.version, total: totals.total }, user: null, visitor: null,
  });

  await deliverOrderNotifications(env, order.id).catch(() => console.error('Order notification remains queued'));
  await autoSendOrders(env, origin, order.id).catch(() => console.error('Bosta booking will retry'));
  return order;
}

// Every PR order, newest first, with its campaign and Bosta status.
export async function prOrders(db) {
  await ensurePrCodes(db);
  const rows = await all(db.prepare(`SELECT o.id, o.number, o.name, o.phone, o.city, o.status, o.created_at,
      c.campaign,
      (SELECT group_concat(i.quantity || ' × ' || i.product_title || ' · ' || i.variant_title, ', ')
        FROM order_items i WHERE i.order_id = o.id) AS items,
      (SELECT coalesce(sum(i.quantity), 0) FROM order_items i WHERE i.order_id = o.id) AS pieces,
      (SELECT coalesce(sum(i.quantity * i.price), 0) FROM order_items i WHERE i.order_id = o.id) AS value
    FROM orders o JOIN pr_codes c ON c.code = o.discount_code
    WHERE o.status <> 'cancelled'
    ORDER BY o.created_at DESC LIMIT 300`));
  const bosta = rows.length ? await bostaStatuses(db, rows.map((r) => r.id)).catch(() => ({})) : {};
  return rows.map((r) => ({ ...r, bosta: bosta[r.id]?.status ?? '' }));
}

export async function manualOrderChoices(db) {
  const [products, rates, campaigns] = await Promise.all([
    all(db.prepare(`SELECT v.id, p.title || ' · ' || v.title AS label, v.price, v.inventory FROM variants v
      JOIN products p ON p.id = v.product_id WHERE v.active = 1 AND p.status = 'active' ORDER BY p.title, v.position`)),
    all(db.prepare('SELECT code, label, amount FROM shipping_rates WHERE active = 1 ORDER BY label')),
    ensurePrCodes(db).then(() => all(db.prepare('SELECT campaign FROM pr_codes GROUP BY campaign ORDER BY max(created_at) DESC LIMIT 50'))),
  ]);
  return { products, rates, campaigns: campaigns.map((r) => r.campaign) };
}
