import { all, initializeTables, makeToken } from './db.js';
import { StoreError } from './http.js';
import { bostaDelivery, bostaLookup, bostaReady } from './bosta-orders.js';
import { limitRequest } from './auth.js';
import { ensureReturns } from './returns.js';

// Simple Bosta exchanges and returns.
// Exchange = Bosta type 30: one trip delivers the new size and picks up the old one.
// Return   = Bosta type 25: the courier picks the item up from the customer.
const ensureTable = initializeTables(`CREATE TABLE IF NOT EXISTS exchanges (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  order_number INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('exchange','return')),
  source TEXT NOT NULL DEFAULT 'customer',
  lines TEXT NOT NULL,
  fee INTEGER NOT NULL DEFAULT 10000,
  note TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('requested','queued','booking','booked','failed','review','received','cancelled')),
  provider_id TEXT NOT NULL DEFAULT '',
  tracking TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  stock_taken INTEGER NOT NULL DEFAULT 0,
  restocked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
CREATE INDEX IF NOT EXISTS exchanges_order ON exchanges(order_id);
CREATE INDEX IF NOT EXISTS exchanges_state ON exchanges(state)`);
const migrated = new WeakSet();
export async function ensureExchanges(db) {
  await ensureTable(db);
  if (migrated.has(db)) return;
  for (const column of ['bosta_cod INTEGER', 'items_edit_until INTEGER NOT NULL DEFAULT 0']) {
    try { await db.prepare('ALTER TABLE exchanges ADD COLUMN ' + column).run(); }
    catch (error) { if (!/duplicate column/i.test(String(error?.message))) throw error; }
  }
  migrated.add(db);
}

export const DEFAULT_FEE = 9900; // 99 EGP flat, paid by the customer.
export const stateLabels = {
  requested: 'New request', queued: 'Sending to Bosta', booking: 'Sending to Bosta', booked: 'Booked on Bosta',
  failed: 'Bosta refused it', review: 'Check Bosta', received: 'Old items received', cancelled: 'Cancelled',
};
const open = ['requested', 'queued', 'booking', 'booked', 'failed', 'review'];

const size = (title) => String(title || '').trim();
export const parseLines = (row) => { try { return JSON.parse(row.lines); } catch { return []; } };

// The website order with its items and, per item, the other sizes of the same product.
export async function orderWithSizes(db, where) {
  const order = await db.prepare(`SELECT o.*, b.raw AS bosta_raw FROM orders o LEFT JOIN order_bosta b ON b.order_id=o.id WHERE ${where.sql}`)
    .bind(...where.values).first();
  if (!order) return null;
  const items = await all(db.prepare(`SELECT i.*, v.product_id FROM order_items i LEFT JOIN variants v ON v.id=i.variant_id WHERE i.order_id=?`).bind(order.id));
  for (const item of items) {
    item.sizes = item.product_id ? await all(db.prepare(`SELECT id, title, inventory FROM variants WHERE product_id=? AND active=1 ORDER BY position, id`).bind(item.product_id)) : [];
  }
  order.items = items;
  order.exchanges = await all(db.prepare('SELECT * FROM exchanges WHERE order_id=? ORDER BY created_at DESC').bind(order.id));
  return order;
}

// Digits only, with Arabic-Indic and Persian digits read as 0-9.
const digits = (v) => String(v ?? '').replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x660)
  .replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 0x6f0).replace(/\D/g, '');
// The last 10 digits of an Egyptian mobile, so 010…, +2010… and 002010… all match.
export const phoneKey = (v) => digits(v).slice(-10);

// Customer check: the phone used for the order AND its order number must both match.
export async function verifiedOrder(env, request, phone, number) {
  await ensureExchanges(env.DB);
  const n = digits(number), key = phoneKey(phone);
  if (!/^\d{1,9}$/.test(n) || key.length < 10) throw new StoreError('Enter your phone number and order number.');
  await limitRequest(env.DB, request, 'exchange-lookup', { subject: 'order:' + Number(n), limit: 12 });
  const found = await env.DB.prepare('SELECT id, phone FROM orders WHERE number=?').bind(Number(n)).first();
  if (!found || phoneKey(found.phone) !== key) throw new StoreError('We could not find an order with this phone number and order number.');
  return orderWithSizes(env.DB, { sql: 'o.id=?', values: [found.id] });
}

export const WINDOW_DAYS = 14;
// When the order was delivered: Bosta's delivery time, else the date it was marked delivered.
async function deliveredAt(db, order) {
  try { const t = Date.parse(JSON.parse(order.bosta_raw || '{}')?.state?.deliveryTime); if (t) return Math.floor(t / 1000); } catch {}
  await ensureReturns(db);
  return db.prepare('SELECT delivered_at FROM order_deliveries WHERE order_id=?').bind(order.id).first('delivered_at');
}

// Reads the chosen items and sizes from a form. Field names: pick_<variantId>, to_<variantId>.
export function chosenLines(order, form, kind) {
  const lines = [];
  for (const item of order.items) {
    if (form.get('pick_' + item.variant_id) !== 'on') continue;
    const line = { variant_id: item.variant_id, title: item.product_title, size: size(item.variant_title), quantity: item.quantity, price: item.price };
    if (kind === 'exchange') {
      const to = item.sizes.find((s) => s.id === String(form.get('to_' + item.variant_id) || ''));
      if (!to || to.id === item.variant_id) throw new StoreError('Choose the new size for ' + item.product_title + '.');
      if (to.inventory !== null && to.inventory < item.quantity) throw new StoreError(item.product_title + ' in ' + to.title + ' is out of stock.');
      line.to_variant_id = to.id; line.to_size = size(to.title);
    }
    lines.push(line);
  }
  if (!lines.length) throw new StoreError('Choose at least one item.');
  return lines;
}

export async function createExchange(env, order, { kind, lines, fee = DEFAULT_FEE, note = '', source = 'customer', queue = false }) {
  if (!['exchange', 'return'].includes(kind)) throw new StoreError('Choose exchange or return.');
  if (source === 'customer') {
    if (order.status !== 'delivered') throw new StoreError('You can request a return or exchange after your order is delivered.');
    if (order.exchanges.some((x) => open.includes(x.state))) throw new StoreError('This order already has an open request. We will contact you soon.');
    const delivered = await deliveredAt(env.DB, order);
    if (delivered && Date.now() / 1000 - delivered > WINDOW_DAYS * 86400) {
      throw new StoreError('Returns and exchanges are available within ' + WINDOW_DAYS + ' days of delivery. Contact us and we will help.');
    }
  }
  const id = makeToken(16);
  await env.DB.prepare(`INSERT INTO exchanges (id, order_id, order_number, kind, source, lines, fee, note, state) VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(id, order.id, order.number, kind, source, JSON.stringify(lines), fee, String(note).slice(0, 800), queue ? 'queued' : 'requested').run();
  await alert(env, `${kind === 'exchange' ? '🔁 EXCHANGE' : '↩️ RETURN'} request · order #${order.number}\n${order.name} · ${order.phone}\n` +
    lines.map((l) => `${l.quantity} × ${l.title} ${l.size}${l.to_size ? ' → ' + l.to_size : ''}`).join('\n') +
    (note ? '\nNote: ' + note : '') + (queue ? '\nApproved automatically. Sending to Bosta now.' : '\nApprove: https://unlisted-shop.com/admin/returns?exchange=' + id));
  return id;
}

// Customer requests are approved on their own and booked on Bosta at once. If Bosta refuses,
// the request waits in the dashboard and the owner gets one alert; the customer still gets a clear answer.
export async function sendCustomerRequest(env, id) {
  try { return await bookExchange(env, id); }
  catch (e) {
    const x = await env.DB.prepare('SELECT order_number, kind, state, detail FROM exchanges WHERE id=?').bind(id).first();
    if (x && x.state !== 'queued') await alert(env, `⚠️ Bosta did not book the ${x.kind} for order #${x.order_number}: ${x.detail || e.message}\nOpen it: https://unlisted-shop.com/admin/returns?exchange=${id}`);
    return '';
  }
}

async function alert(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: 'UNLISTED · ' + text, link_preview_options: { is_disabled: true } }),
    });
  } catch { /* Alerts never block the request. */ }
}

const phone = (v) => { const d = String(v).replace(/\D/g, ''); return d.startsWith('20') && d.length === 12 ? '0' + d.slice(2) : d; };

// Customer address in Bosta's format. Reuses the original Bosta delivery's area when there is one.
async function address(env, order) {
  let raw = null;
  try { raw = order.bosta_raw ? JSON.parse(order.bosta_raw).dropOffAddress : null; } catch { raw = null; }
  if (raw?.city?.name && raw?.district?._id) {
    return { firstLine: raw.firstLine || order.address, city: raw.city.name, districtId: raw.district._id,
      ...(raw.buildingNumber ? { buildingNumber: raw.buildingNumber } : {}), ...(raw.floor ? { floor: raw.floor } : {}), ...(raw.apartment ? { apartment: raw.apartment } : {}) };
  }
  const found = await bostaLookup(env)(order);
  if (!found.city) throw new StoreError('Bosta does not know the city “' + order.city + '”.');
  return { firstLine: order.address, city: found.city.name, ...(found.match ? { districtId: found.match } : { districtName: order.city }) };
}

export function exchangePayload(env, x, order, addr) {
  const lines = parseLines(x), count = lines.reduce((n, l) => n + l.quantity, 0) || 1;
  const [first, ...rest] = order.name.trim().split(/\s+/);
  const describe = (to) => lines.map((l) => `${l.quantity}x ${l.title} ${to ? l.to_size : l.size}`).join(', ').slice(0, 250);
  const base = {
    ...(env.BOSTA_BUSINESS_LOCATION_ID ? { businessLocationId: env.BOSTA_BUSINESS_LOCATION_ID } : {}),
    businessReference: 'UNLISTED-' + order.number + '-' + (x.kind === 'exchange' ? 'EX' : 'RT') + '-' + x.id.slice(0, 6),
    receiver: { firstName: first, lastName: rest.join(' ') || first, phone: phone(order.phone), email: order.email },
    notes: `UNLISTED order #${order.number} ${x.kind}: ` + (x.kind === 'exchange' ? `deliver ${describe(true)}; collect ${describe(false)}` : `collect ${describe(false)}`),
  };
  if (x.kind === 'exchange') return {
    ...base, type: 30, cod: x.fee / 100, allowToOpenPackage: false,
    specs: { packageType: 'Parcel', size: 'MEDIUM', packageDetails: { itemsCount: count, description: 'New: ' + describe(true) } },
    returnSpecs: { packageType: 'Parcel', size: 'MEDIUM', packageDetails: { itemsCount: count, description: 'Return: ' + describe(false) } },
    dropOffAddress: addr,
  };
  return {
    ...base, type: 25, cod: 0,
    specs: { packageType: 'Parcel', size: 'MEDIUM', packageDetails: { itemsCount: count, description: 'Return: ' + describe(false) } },
    pickupAddress: addr,
  };
}

// Books one queued request on Bosta. Claimed first, so it is never booked twice.
export async function bookExchange(env, id) {
  const db = env.DB;
  await ensureExchanges(db);
  if (!bostaReady(env)) throw new StoreError('Bosta is not connected.');
  const x = await db.prepare(`UPDATE exchanges SET state='booking', updated_at=unixepoch() WHERE id=? AND state='queued' RETURNING *`).bind(id).first();
  if (!x) throw new StoreError('This request is not waiting to be sent.');
  const order = await orderWithSizes(db, { sql: 'o.id=?', values: [x.order_id] });
  let payload;
  try { payload = exchangePayload(env, x, order, await address(env, order)); }
  catch (e) {
    await db.prepare(`UPDATE exchanges SET state='failed', detail=?, updated_at=unixepoch() WHERE id=?`).bind(String(e.message).slice(0, 300), id).run();
    throw e;
  }
  let r, data;
  try {
    r = await fetch('https://app.bosta.co/api/v2/deliveries?apiVersion=1', {
      method: 'POST', headers: { Authorization: env.BOSTA_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
    });
    data = await r.json().catch(() => ({}));
  } catch {
    await db.prepare(`UPDATE exchanges SET state='review', detail='No answer from Bosta. Check Bosta before trying again.', updated_at=unixepoch() WHERE id=?`).bind(id).run();
    throw new StoreError('No answer from Bosta. Check Bosta before trying again.');
  }
  if ((r.status >= 400 && r.status < 500) || data.success === false) {
    const why = String(data?.message || data?.error?.message || data?.error || 'HTTP ' + r.status).slice(0, 300);
    await db.prepare(`UPDATE exchanges SET state='failed', detail=?, updated_at=unixepoch() WHERE id=?`).bind('Bosta: ' + why, id).run();
    throw new StoreError('Bosta did not book it: ' + why);
  }
  const body = data.data, tracking = String(body?.trackingNumber || '');
  if (!r.ok || data.success !== true || !tracking) {
    await db.prepare(`UPDATE exchanges SET state='review', detail='Unclear answer from Bosta. Check Bosta before trying again.', updated_at=unixepoch() WHERE id=?`).bind(id).run();
    throw new StoreError('Unclear answer from Bosta. Check Bosta before trying again.');
  }
  // Take the new sizes out of stock once.
  const take = parseLines(x).filter((l) => l.to_variant_id).map((l) =>
    db.prepare('UPDATE variants SET inventory=max(0, inventory-?) WHERE id=? AND inventory IS NOT NULL').bind(l.quantity, l.to_variant_id));
  await db.batch([
    db.prepare(`UPDATE exchanges SET state='booked', provider_id=?, tracking=?, status='New', detail='', stock_taken=?, bosta_cod=?, updated_at=unixepoch() WHERE id=?`)
      .bind(String(body._id || ''), tracking, take.length ? 1 : 0, payload.cod * 100, id),
    ...take,
  ]);
  await alert(env, `✅ Bosta ${x.kind} booked · order #${order.number} · tracking ${tracking}` + (x.kind === 'exchange' ? `\nCustomer pays ${x.fee / 100} EGP to the courier.` : ''));
  return tracking;
}

// Owner actions from the dashboard.
export async function manageExchange(env, form) {
  const db = env.DB;
  await ensureExchanges(db);
  const id = String(form.get('id') || ''), op = String(form.get('op') || '');
  const x = await db.prepare('SELECT * FROM exchanges WHERE id=?').bind(id).first();
  if (!x) throw new StoreError('Request not found.', 404);
  if (op === 'send') {
    if (!['requested', 'failed'].includes(x.state) && !(x.state === 'review' && form.get('checked') === 'on')) throw new StoreError('This request cannot be sent now.');
    if (form.get('fee') != null && form.get('fee') !== '') {
      const fee = Math.round(Number(form.get('fee')) * 100);
      if (!Number.isFinite(fee) || fee < 0 || fee > 500000) throw new StoreError('Check the fee.');
      await db.prepare('UPDATE exchanges SET fee=? WHERE id=?').bind(fee, id).run();
    }
    await db.prepare(`UPDATE exchanges SET state='queued', updated_at=unixepoch() WHERE id=?`).bind(id).run();
    return bookExchange(env, id);
  }
  if (op === 'fee') {
    if (x.state !== 'booked' || x.kind !== 'exchange') throw new StoreError('Only a booked exchange can change its fee here.');
    const fee = Math.round(Number(form.get('fee')) * 100);
    if (!Number.isFinite(fee) || fee < 0 || fee > 500000) throw new StoreError('Check the fee.');
    await db.prepare('UPDATE exchanges SET fee=?, updated_at=unixepoch() WHERE id=?').bind(fee, id).run();
    await pushFee(env, { ...x, fee });
    return;
  }
  if (op === 'edit-return-items') return editReturnItems(env, x, form);
  if (op === 'tracking') {
    const tracking = String(form.get('tracking') || '').trim();
    if (!/^[\w-]{4,40}$/.test(tracking)) throw new StoreError('Enter the Bosta tracking number.');
    const take = x.stock_taken ? [] : parseLines(x).filter((l) => l.to_variant_id).map((l) =>
      db.prepare('UPDATE variants SET inventory=max(0, inventory-?) WHERE id=? AND inventory IS NOT NULL').bind(l.quantity, l.to_variant_id));
    await db.batch([db.prepare(`UPDATE exchanges SET state='booked', tracking=?, detail='Added by hand', stock_taken=?, updated_at=unixepoch() WHERE id=? AND state NOT IN ('received','cancelled')`).bind(tracking, take.length || x.stock_taken ? 1 : 0, id), ...take]);
    return;
  }
  if (op === 'received') {
    if (x.state !== 'booked') throw new StoreError('Book it on Bosta first.');
    await receiveExchange(db,x,form.get('restock')==='on');
    return;
  }
  if (op === 'cancel') {
    if (['received', 'cancelled'].includes(x.state)) throw new StoreError('Already closed.');
    if (x.state === 'booked' && form.get('checked') !== 'on') throw new StoreError('Cancel it in Bosta first, then tick the box.');
    const back = x.stock_taken ? parseLines(x).filter((l) => l.to_variant_id).map((l) =>
      db.prepare('UPDATE variants SET inventory=inventory+? WHERE id=? AND inventory IS NOT NULL').bind(l.quantity, l.to_variant_id)) : [];
    const [cancelled] = await db.batch([db.prepare(`UPDATE exchanges SET state='cancelled', stock_taken=0, updated_at=unixepoch()
      WHERE id=? AND items_edit_until<=unixepoch()`).bind(id), ...back]);
    if (!cancelled.meta.changes) throw new StoreError('The return is being edited. Refresh and try again.');
    return;
  }
  throw new StoreError('Unknown action.');
}

async function editReturnItems(env, x, form) {
  if (x.kind !== 'return' || x.state !== 'booked' || !x.tracking || !bostaReady(env)) {
    throw new StoreError('Choose an open return with a Bosta tracking number.');
  }
  const db = env.DB;
  const order = await orderWithSizes(db, { sql: 'o.id=?', values: [x.order_id] });
  if (!order || form.get('previous_lines') !== x.lines) throw new StoreError('Refresh the return before editing its items.');
  const lines = chosenLines(order, form, 'return');
  const itemsCount = lines.reduce((count, line) => count + line.quantity, 0);
  const description = 'Return: ' + lines.map((line) => `${line.quantity}x ${line.title} ${line.size}`.trim()).join('; ');
  if (description.length > 250) throw new StoreError('The selected item description is too long for Bosta.');

  const lease = await db.prepare(`UPDATE exchanges SET items_edit_until=unixepoch()+90
    WHERE id=? AND state='booked' AND tracking=? AND lines=? AND items_edit_until<=unixepoch()
    RETURNING items_edit_until`).bind(x.id, x.tracking, x.lines).first('items_edit_until');
  if (!lease) throw new StoreError('The return changed or is being edited. Refresh and try again.');

  try {
    const readPickup = async () => {
      const delivery = await bostaDelivery(env, x.tracking);
      if (!delivery || delivery.error) throw new StoreError('Could not verify this pickup on Bosta. Refresh before trying again.');
      const pickup = JSON.parse(delivery.raw);
      if (Number(pickup.type?.code ?? pickup.type) !== 25 || (x.provider_id && pickup._id && x.provider_id !== String(pickup._id))) {
        throw new StoreError('The tracking number does not match this Bosta return.');
      }
      return pickup;
    };
    const matches = (pickup) => {
      const details = pickup.returnSpecs?.packageDetails;
      return Number(details?.itemsCount) === itemsCount && details?.description === description;
    };

    let pickup = await readPickup();
    if (!matches(pickup)) {
      if (![10, 11, 20].includes(Number(pickup.state?.code))) {
        throw new StoreError('Bosta has moved past the editable pickup stage.');
      }
      const { ok, why } = await updateBostaDelivery(env, x, {
        returnSpecs: { ...(pickup.returnSpecs || {}), packageDetails: { ...pickup.returnSpecs?.packageDetails, itemsCount, description } },
        notes: `UNLISTED order #${order.number} return: collect ${description.slice(8)}`,
      });
      if (!ok) throw new StoreError('Bosta did not confirm the item edit: ' + why);
      pickup = await readPickup();
      if (!matches(pickup)) throw new StoreError('Bosta did not show the updated items. Check the pickup details before saving again.');
    }
    const result = await db.prepare(`UPDATE exchanges SET lines=?, updated_at=unixepoch()
      WHERE id=? AND state='booked' AND tracking=? AND items_edit_until=?`)
      .bind(JSON.stringify(lines), x.id, x.tracking, lease).run();
    if (!result.meta.changes) throw new StoreError('The pickup changed while saving. Check both records before trying again.');
  } finally {
    await db.prepare('UPDATE exchanges SET items_edit_until=0 WHERE id=? AND items_edit_until=?').bind(x.id, lease).run();
  }
}

// Changes the cash the courier collects on a booked exchange.
async function pushFee(env, x) {
  if (!bostaReady(env) || !x.provider_id || x.bosta_cod === x.fee) return;
  const { ok, why } = await updateBostaDelivery(env, x, { cod: x.fee / 100 });
  await env.DB.prepare('UPDATE exchanges SET bosta_cod=?, detail=?, updated_at=unixepoch() WHERE id=?')
    .bind(ok ? x.fee : x.bosta_cod, ok ? '' : 'Fee not changed on Bosta: ' + why, x.id).run();
  if (!ok) throw new StoreError('Bosta did not change the amount: ' + why);
}

async function updateBostaDelivery(env, x, payload) {
  let ok = false, why = '';
  // Bosta's update route: try the tracking-number route first, then the delivery ID route.
  const paths = ['deliveries/business/' + encodeURIComponent(x.tracking)];
  if (x.provider_id) paths.push('deliveries/' + encodeURIComponent(x.provider_id));
  try {
    for (const path of paths) {
      const r = await fetch('https://app.bosta.co/api/v2/' + path, {
        method: 'PUT', headers: { Authorization: env.BOSTA_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
      });
      const data = await r.json().catch(() => ({}));
      ok = r.ok && data.success !== false;
      why = ok ? '' : String(data?.message || 'HTTP ' + r.status).slice(0, 200);
      if (ok || (r.status !== 404 && r.status !== 405)) break;
    }
  } catch { why = 'No answer from Bosta'; }
  return { ok, why };
}

// Shipment status is reconciled by the shared Bosta sync.
export async function runExchanges(env) {
  if (!bostaReady(env)) return;
  await ensureExchanges(env.DB);
  for (const { id } of await all(env.DB.prepare(`SELECT id FROM exchanges WHERE state='queued' ORDER BY created_at LIMIT 5`))) {
    try { await bookExchange(env, id); } catch { /* State and reason are saved on the row. */ }
  }
  for (const x of await all(env.DB.prepare(`SELECT * FROM exchanges WHERE state='booked' AND kind='exchange' AND bosta_cod IS NOT NULL AND bosta_cod<>fee AND detail NOT LIKE 'Fee not changed%' LIMIT 5`))) {
    try { await pushFee(env, x); } catch { /* Reason saved on the row. */ }
  }
}
// Restock and close in one D1 transaction, including concurrent owner actions and webhook replays.
export async function receiveExchange(db,x,restock) {
  const lines=parseLines(x);
  const missing=restock && (!lines.length || await db.prepare(`SELECT count(*) AS n FROM json_each(?)
    LEFT JOIN variants v ON v.id=json_extract(value,'$.variant_id') WHERE v.inventory IS NULL`).bind(x.lines).first('n'));
  if(missing) throw new StoreError('Match each returned item to a tracked inventory size before restocking.');
  const guard="EXISTS(SELECT 1 FROM exchanges WHERE id=? AND state='booked' AND tracking=? AND lines=? AND items_edit_until<=unixepoch())";
  const commands=restock?lines.map(l=>db.prepare(`UPDATE variants SET inventory=inventory+? WHERE id=? AND ${guard}`)
    .bind(l.quantity,l.variant_id,x.id,x.tracking,x.lines)):[];
  commands.push(db.prepare(`UPDATE exchanges SET state='received',restocked=?,updated_at=unixepoch()
    WHERE id=? AND state='booked' AND tracking=? AND lines=? AND items_edit_until<=unixepoch()`)
    .bind(Number(restock),x.id,x.tracking,x.lines));
  const results = await db.batch(commands);
  if (!results.at(-1).meta.changes) {
    const current = await db.prepare('SELECT state FROM exchanges WHERE id=?').bind(x.id).first('state');
    if (current !== 'received') throw new StoreError('The return changed before receipt could be recorded.');
  }
}
