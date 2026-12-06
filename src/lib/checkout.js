import { all, isToken, makeToken, sha256, statements, unixNow } from './db.js';
import { orderNo } from './order-number.js';
import { getCart, cartId } from './cart.js';
import { currentUser, sendEmail } from './auth.js';
import { emailValue, StoreError, textValue } from './http.js';
import { money } from './content.js';
import { ensureOffers } from './offer-schema.js';
import { prCode } from './pr-codes.js';
import { areaLabel, checkoutAreas, ensureOrderAreas } from './bosta-orders.js';

export const holdSeconds = 30 * 60;
export const acceptedOrder = "(status <> 'cancelled' AND (payment_method = 'cod' OR payment_status IN ('paid','refunded')))";
// A free order placed with a one-time PR code. It is marketing, not a sale, so sales reports leave it out
// and show it under PR instead. `t` is the orders table alias with its dot (e.g. 'o.'). Call ensurePrCodes first.
export const prOrder = (t = '') => `(${t}discount_code IS NOT NULL AND ${t}discount_code IN (SELECT code FROM pr_codes))`;
export const saleOrder = (t = '') => `(${acceptedOrder} AND NOT ${prOrder(t)})`;

export function checkoutReady(env, settings) {
  return env.CHECKOUT_ENABLED === 'true' && Boolean(settings.checkout_enabled);
}

export function discountCode(input) {
  const code = input.trim().toUpperCase();
  if (code && !/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(code)) throw new StoreError('Enter a valid discount code.');
  return code;
}

export function checkoutInput(form) {
  const phone = textValue(form, 'phone', 24);
  if (!/^\+?[\d ()-]{8,24}$/.test(phone) || phone.replace(/\D/g, '').length < 8) {
    throw new StoreError('Enter a valid phone number.');
  }
  // Bosta needs street (first line), building and apartment. They are entered separately
  // and stored as one address line so orders, notifications and exports keep working.
  let address, parts = {};
  if (form.has('street')) {
    parts = {
      street: textValue(form, 'street', 200),
      building: textValue(form, 'building', 60),
      apartment: textValue(form, 'apartment', 40),
    };
    address = [parts.street, 'Building ' + parts.building, parts.apartment && 'Apt ' + parts.apartment].filter(Boolean).join(', ');
  } else {
    address = textValue(form, 'address', 350);
  }
  return {
    name: textValue(form, 'name', 100),
    email: emailValue(form),
    phone,
    address,
    ...parts,
    city: textValue(form, 'city', 100, !form.has('district')),
    district: textValue(form, 'district', 40, false),
    governorate: textValue(form, 'governorate', 80),
    coupon: discountCode(textValue(form, 'discount', 32, false)),
    method: textValue(form, 'payment_method', 12),
  };
}

// Bosta needs a district from its own list. When Bosta has a list for the governorate,
// the customer must pick from it and the order keeps Bosta's district ID.
export async function withArea(db, input) {
  const areas = await checkoutAreas(db, input.governorate);
  if (!areas.length) {
    if (!input.city) throw new StoreError('Enter your city or area.');
    return { ...input, district: '' };
  }
  const area = areas.find((a) => a.id === input.district);
  if (!area) throw new StoreError('Choose your area from the list.');
  return { ...input, city: areaLabel(area) };
}

export async function shippingRates(db) {
  return all(db.prepare('SELECT code, label, amount FROM shipping_rates WHERE active = 1 ORDER BY label'));
}

export async function quote(db, id, governorate, code, requireInventory = true) {
  const [cart, rate] = await Promise.all([
    getCart(db, id),
    db.prepare('SELECT code, label, amount FROM shipping_rates WHERE code = ? AND active = 1').bind(governorate).first(),
  ]);
  if (!cart.items.length) throw new StoreError('Your cart is empty.');
  if (!rate) throw new StoreError('Select a governorate we deliver to.');
  if (cart.items.some((item) => !item.available || (requireInventory && item.inventory === null))) {
    throw new StoreError('One or more items are currently unavailable for checkout. Review your cart.', 409);
  }
  if (cart.hasOffer && code && !await db.prepare('SELECT 1 FROM rma_credit WHERE code=?').bind(code).first()) {
    throw new StoreError('Discount codes cannot be combined with COZY offers. Remove the code to continue.');
  }
  const coupon = code ? await db.prepare(`SELECT code, kind, value FROM discounts WHERE code = ? AND active = 1
    AND min_subtotal <= ? AND (max_uses IS NULL OR uses < max_uses)
    AND (starts_at IS NULL OR starts_at <= unixepoch()) AND (ends_at IS NULL OR ends_at > unixepoch())`)
    .bind(code, cart.subtotal).first() : null;
  if (code && !coupon) throw new StoreError('This discount code is unavailable for your order.');
  // A PR code covers the pieces and the delivery, up to its piece limit.
  const pr = coupon ? await prCode(db, coupon.code) : null;
  if (pr) {
    const pieces = cart.items.reduce((n, item) => n + item.quantity, 0);
    if (pieces > pr.max_items) {
      throw new StoreError('This gift code covers ' + pr.max_items + (pr.max_items === 1 ? ' piece' : ' pieces') + '. Remove the extra items to continue.');
    }
  }
  const delivery = pr ? { ...rate, amount: 0 } : rate;
  const discount = coupon
    ? Math.min(cart.subtotal, coupon.kind === 'percent' ? Math.floor(cart.subtotal * coupon.value / 100) : coupon.value)
    : 0;
  return { ...cart, rate: delivery, discount, gift: Boolean(pr), total: cart.subtotal + delivery.amount - discount };
}

export async function placeOrder(db, { id, key, input, expected, user, visitor }) {
  if (!isToken(id) || !isToken(key)) throw new StoreError('Start checkout from your cart.');
  const requestDigest = await sha256(JSON.stringify([id, input, expected]));
  async function previousOrder() {
    const order = await db.prepare('SELECT * FROM orders WHERE checkout_key = ?').bind(key).first();
    if (order && (order.cart_id !== id || order.request_digest !== requestDigest)) {
      throw new StoreError('This checkout was already submitted. Reopen the checkout page.', 409);
    }
    return order;
  }
  const previous = await previousOrder();
  if (previous) return { order: previous, created: false };
  input = await withArea(db, input);
  if (input.district) await ensureOrderAreas(db);

  let totals;
  try {
    totals = await quote(db, id, input.governorate, input.coupon);
  } catch (error) {
    const retry = await previousOrder();
    if (retry) return { order: retry, created: false };
    throw error;
  }

  if (totals.version !== expected?.version || totals.total !== expected?.total) {
    throw new StoreError('The cart or total changed. Review your order again.', 409);
  }
  const orderId = makeToken(16);
  if (!['cod','card','wallet'].includes(input.method)) throw new StoreError('Select an available payment method.');
  // A free PR order has nothing to pay, so it is booked as cash on delivery with nothing to collect.
  const card = !totals.gift && input.method !== 'cod';
  if (card && totals.total === 0) throw new StoreError('Choose cash on delivery for a zero-total order.');
  try {
    await statements(db, [
      [`INSERT INTO orders (id, checkout_key, request_digest, cart_id, cart_version, customer_id,
        visitor_id, visitor_day, email, name, phone, address, city, shipping_code, shipping_label,
        currency, subtotal, shipping, discount, discount_code, total, payment_method, payment_status, expires_at, number)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'EGP', ?, ?, ?, ?, ?, ?, ?, ?,
          (SELECT coalesce(max(number), 0) + 1 FROM orders))`,
      orderId, key, requestDigest, id, totals.version, user?.email === input.email ? user.id : null,
      visitor?.id ?? null, visitor?.day ?? null, input.email, input.name, input.phone, input.address,
      input.city, totals.rate.code, totals.rate.label, totals.subtotal, totals.rate.amount, totals.discount,
      input.coupon || null, totals.total, card ? 'card' : 'cod', card ? 'pending' : 'unpaid', card ? unixNow() + holdSeconds : null],
      ...totals.items.map((item) => [`INSERT INTO order_items
        (order_id, variant_id, product_title, variant_title, sku, quantity, price) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      orderId, item.id, item.title, item.variant_title, item.sku, item.quantity, item.price]),
      ['INSERT INTO order_cozy_sets(order_id,hoodie_id,sweats_id,quantity) SELECT ?,hoodie_id,sweats_id,quantity FROM cart_cozy_sets WHERE cart_id=?',orderId,id],
      ['DELETE FROM cart_cozy_sets WHERE cart_id=?',id],
      ['INSERT INTO order_payment_choices (order_id, method) VALUES (?, ?)', orderId, card ? input.method : 'cod'],
      ['INSERT INTO order_notifications (order_id) VALUES (?)', orderId],
      ...(input.district ? [['INSERT INTO order_bosta_areas (order_id, district_id) VALUES (?, ?)', orderId, input.district]] : []),
      ['DELETE FROM checkout_drafts WHERE cart_id = ?', id],
      ['DELETE FROM cart_items WHERE cart_id = ?', id],
      ['UPDATE carts SET version = version + 1, updated_at = unixepoch() WHERE id = ?', id],
    ]);
  } catch (error) {
    const retry = await previousOrder();
    if (retry) return { order: retry, created: false };
    if (/inventory or cart changed|shipping changed|discount changed|cart changed|checkout disabled/.test(error.message)) {
      throw new StoreError('Inventory or checkout settings changed. Review your cart and try again.', 409);
    }
    throw error;
  }
  return { order: await db.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first(), created: true };
}

export async function visibleOrder(env, context, id) {
  if (!isToken(id, 16)) return null;
  const [order, user] = await Promise.all([
    env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first(),
    currentUser(env, context),
  ]);
  if (!order || (order.cart_id !== cartId(context) && order.email !== user?.email)) return null;
  return order;
}

export async function orderLines(db, id) {
  return all(db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY product_title, variant_title').bind(id));
}

export async function orderSets(db, id) {
  await ensureOffers(db);
  return all(db.prepare(`SELECT bundle.quantity, hoodie.variant_title AS hoodie_size, sweats.variant_title AS sweats_size
    FROM order_cozy_sets bundle
    JOIN order_items hoodie ON hoodie.order_id=bundle.order_id AND hoodie.variant_id=bundle.hoodie_id
    JOIN order_items sweats ON sweats.order_id=bundle.order_id AND sweats.variant_id=bundle.sweats_id
    WHERE bundle.order_id=? ORDER BY bundle.hoodie_id,bundle.sweats_id`).bind(id));
}

export async function sendReceipt(env, order, origin) {
  return sendEmail(env, {
    to: order.email,
    subject: 'UNLISTED™ order ' + orderNo(order),
    text: 'Thank you for your order. Total: ' + money(order.total, true) +
      (order.payment_method === 'cod' ? ' · Cash on delivery.' : ' · Paid.') +
      '\n\nYour order number is ' + orderNo(order) + '.' +
      '\n\nView your order (no account needed, just this email):\n' + new URL('/account', origin) +
      '\n\nReturn or exchange your order:\n' + new URL('/return-exchange', origin),
    key: 'unlisted-order-' + order.id,
  });
}
