import { all } from './db.js';
import { StoreError } from './http.js';
import { ensureReturns } from './returns.js';

// Send website orders to Bosta as deliveries. Each order is claimed once in
// order_bosta before calling Bosta, so a double click never books it twice.
const ready = new WeakSet();
export async function ensureBostaOrders(db) {
  if (ready.has(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS order_bosta (
    order_id TEXT PRIMARY KEY REFERENCES orders(id),
    state TEXT NOT NULL CHECK (state IN ('running','booked','review')),
    provider_id TEXT NOT NULL DEFAULT '', tracking TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`).run();
  // Bosta's own tracking status (Created, Picked up, Delivered, ...).
  for (const column of ["status TEXT NOT NULL DEFAULT ''", "raw TEXT NOT NULL DEFAULT ''"]) {
    try { await db.prepare('ALTER TABLE order_bosta ADD COLUMN ' + column).run(); }
    catch (error) { if (!/duplicate column/i.test(String(error?.message))) throw error; }
  }
  ready.add(db);
}

export const bostaReady = (env) => Boolean(env.BOSTA_API_KEY);

const norm = (v) => String(v || '').toLowerCase().normalize('NFKD').replace(/[ً-ٟ]/g, '')
  .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
  .replace(/\b(el|al)[\s-]+/g, '').replace(/^ال/, '').replace(/[^a-z0-9؀-ۿ]+/g, '');
const listOf = (d) => [d?.data?.list, d?.data?.cities, d?.data?.districts, d?.data, d].find(Array.isArray) ?? [];
const names = (x) => [x?.name, x?.nameAr, x?.districtName, x?.districtOtherName, x?.zoneName, x?.code, x?.alias].filter(Boolean).map(norm);
// Store governorates that Bosta files under another city.
const cityAliases = { '6thofoctober': 'giza', 'sheikhzayed': 'giza', 'القاهره': 'cairo', 'الجيزه': 'giza', 'اسكندريه': 'alexandria', 'الاسكندريه': 'alexandria' };
const districtAliases = { masrgedida: 'heliopolis', misrgadida: 'heliopolis', مصرالجديده: 'heliopolis', maadigedida: 'newmaadi', maadigadida: 'newmaadi' };

async function bostaGet(env, path) {
  const r = await fetch('https://app.bosta.co/api/v2' + path, { headers: { Authorization: env.BOSTA_API_KEY }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new StoreError('Bosta lookup failed (HTTP ' + r.status + ').');
  return r.json();
}

const pick = (list, wanted) => {
  const keys = wanted.map(norm).filter(Boolean).flatMap((k) => [k, cityAliases[k], districtAliases[k]].filter(Boolean));
  return list.find((x) => x.keys.some((k) => keys.includes(k)))
    ?? list.find((x) => x.keys.some((k) => k.length > 3 && keys.some((w) => w.length > 3 && (k.includes(w) || w.includes(k)))));
};

// One lookup session per request: cities once, districts once per city.
export function bostaLookup(env) {
  let cities;
  const districts = new Map();
  return async function areas(order) {
    cities ??= listOf(await bostaGet(env, '/cities')).map((c) => ({ id: c._id || c.id, name: c.name, keys: names(c) }));
    const city = pick(cities, [order.shipping_label, order.shipping_code, order.city]);
    if (!city) return { city: null, options: [], match: null };
    if (!districts.has(city.id)) {
      const raw = listOf(await bostaGet(env, '/cities/' + encodeURIComponent(city.id) + '/districts'));
      districts.set(city.id, raw.flatMap((d) => Array.isArray(d.districts)
        ? d.districts.map((x) => ({ id: x.districtId || x._id || x.id, label: (x.districtName || x.name) + (d.zoneName && d.zoneName !== (x.districtName || x.name) ? ' — ' + d.zoneName : ''), keys: [...names(x), norm(d.zoneName)] }))
        : [{ id: d.districtId || d._id || d.id, label: d.districtName || d.name, keys: names(d) }])
        .filter((x) => x.id && x.label).sort((a, b) => a.label.localeCompare(b.label)));
    }
    const options = districts.get(city.id);
    const match = pick(options, [order.city, order.shipping_label, ...String(order.address).split(/[,،]/)]);
    return { city, options, match: match?.id ?? null };
  };
}

export async function ordersForBosta(db, ids) {
  await ensureBostaOrders(db);
  const valid = [...new Set(ids)].filter((id) => /^[0-9a-f]{32}$/.test(id)).slice(0, 50);
  if (!valid.length) return [];
  return all(db.prepare(`SELECT o.*, coalesce((SELECT method FROM order_payment_choices WHERE order_id=o.id), o.payment_method) AS method,
      (SELECT coalesce(sum(quantity),0) FROM order_items WHERE order_id=o.id) AS items,
      b.state AS bosta_state, b.tracking AS bosta_tracking
    FROM orders o LEFT JOIN order_bosta b ON b.order_id=o.id
    WHERE o.id IN (${valid.map(() => '?').join(',')}) ORDER BY o.number`).bind(...valid));
}

export const canSend = (o) => ['new', 'confirmed'].includes(o.status) && !o.tracking && !o.bosta_state &&
  (o.method === 'cod' || o.payment_status === 'paid');
export const codAmount = (o) => o.method === 'cod' && o.payment_status === 'unpaid' ? o.total / 100 : 0;

const phone = (v) => { const d = String(v).replace(/\D/g, ''); return d.startsWith('20') && d.length === 12 ? '0' + d.slice(2) : d; };

export function deliveryPayload(env, o, city, districtId) {
  const area = districtId ? { districtId } : { districtName: o.city };
  const [first, ...rest] = o.name.trim().split(/\s+/);
  return {
    type: 10,
    ...(env.BOSTA_BUSINESS_LOCATION_ID ? { businessLocationId: env.BOSTA_BUSINESS_LOCATION_ID } : {}),
    businessReference: 'UNLISTED-' + (o.number ?? o.id),
    cod: codAmount(o),
    specs: { packageType: 'Parcel', size: 'MEDIUM', packageDetails: { itemsCount: Math.max(1, o.items), description: 'UNLISTED order #' + (o.number ?? '') } },
    receiver: { firstName: first, lastName: rest.join(' ') || first, phone: phone(o.phone), email: o.email },
    dropOffAddress: { firstLine: o.address, city: city.name, ...area },
    allowToOpenPackage: false,
    notes: 'UNLISTED order #' + (o.number ?? o.id),
  };
}

// Returns { booked: [numbers], failed: ['#n: reason'] }.
export async function sendOrdersToBosta(env, form) {
  if (!bostaReady(env)) throw new StoreError('Bosta is not connected. Add BOSTA_API_KEY in Cloudflare.');
  const db = env.DB;
  const orders = await ordersForBosta(db, form.getAll('id').map(String));
  if (!orders.length) throw new StoreError('Select at least one order.');
  const areas = bostaLookup(env);
  const booked = [], failed = [];
  for (const o of orders) {
    const label = '#' + (o.number ?? o.id.slice(0, 8));
    if (!canSend(o)) { failed.push(label + ': already sent or not ready'); continue; }
    let city, districtId = String(form.get('zone_' + o.id) ?? '').slice(0, 100);
    try { const found = await areas(o); city = found.city; districtId ||= found.match ?? ''; }
    catch (e) { failed.push(label + ': ' + e.message); continue; }
    if (!city) { failed.push(label + ': Bosta does not know “' + o.shipping_label + '”'); continue; }
    const claim = await db.prepare(`INSERT INTO order_bosta (order_id, state) VALUES (?, 'running')
      ON CONFLICT (order_id) DO NOTHING RETURNING order_id`).bind(o.id).first();
    if (!claim) { failed.push(label + ': already sent'); continue; }
    try {
      let r;
      try {
        r = await fetch('https://app.bosta.co/api/v2/deliveries?apiVersion=1', {
          method: 'POST', headers: { Authorization: env.BOSTA_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify(deliveryPayload(env, o, city, districtId)), signal: AbortSignal.timeout(15000),
        });
      } catch { throw new Error('no answer'); }
      const data = await r.json().catch(() => ({}));
      if ((r.status >= 400 && r.status < 500) || data.success === false) {
        // Bosta refused it, so nothing was created: release the claim so it can be fixed and resent.
        await db.prepare('DELETE FROM order_bosta WHERE order_id = ?').bind(o.id).run();
        failed.push(label + ': ' + String(data?.message || data?.error?.message || data?.error || 'HTTP ' + r.status).slice(0, 160) + (districtId ? '' : ' (choose the area: /admin/bosta?id=' + o.id + ')'));
        continue;
      }
      const body = data.data, tracking = String(body?.trackingNumber || body?._id || '');
      if (!r.ok || data.success !== true || !tracking) throw new Error('unconfirmed');
      await db.batch([
        db.prepare("UPDATE order_bosta SET state='booked', provider_id=?, tracking=?, status=?, updated_at=unixepoch() WHERE order_id=?")
          .bind(String(body._id || ''), tracking, String(body.state?.value || 'Created').slice(0, 80), o.id),
        db.prepare("UPDATE orders SET status='shipped', tracking=?, updated_at=unixepoch() WHERE id=? AND status IN ('new','confirmed')").bind(tracking, o.id),
      ]);
      booked.push(label);
    } catch {
      await db.prepare("UPDATE order_bosta SET state='review', detail='No clear answer from Bosta', updated_at=unixepoch() WHERE order_id=?").bind(o.id).run();
      failed.push(label + ': no clear answer from Bosta — check Bosta before resending');
    }
  }
  return { booked, failed };
}

// What Bosta has on file for a booked order, for checking type, address and cash.
export async function bostaDelivery(env, tracking) {
  if (!bostaReady(env) || !/^[\w-]{4,40}$/.test(tracking ?? '')) return null;
  try {
    const r = await fetch('https://app.bosta.co/api/v2/deliveries/business/' + encodeURIComponent(tracking),
      { headers: { Authorization: env.BOSTA_API_KEY }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return { error: 'Bosta did not answer (HTTP ' + r.status + ').' };
    const d = (await r.json())?.data ?? {};
    const raw = JSON.stringify(d).slice(0, 20000);
    const name = (v) => typeof v === 'string' ? v : v?.name ?? v?.nameAr ?? '';
    const a = d.dropOffAddress ?? {};
    return {
      type: name(d.type) || d.type?.value || String(d.type?.code ?? ''),
      state: d.state?.value ?? name(d.state),
      cod: d.cod ?? 0,
      raw,
      address: [a.firstLine, name(a.district) || a.districtName, name(a.zone), name(a.city)].filter(Boolean).join(' · '),
    };
  } catch { return { error: 'Bosta did not answer.' }; }
}

export async function bostaStatuses(db, ids) {
  await ensureBostaOrders(db);
  const valid = ids.filter((id) => /^[0-9a-f]{32}$/.test(id));
  if (!valid.length) return {};
  const rows = await all(db.prepare(`SELECT order_id, status FROM order_bosta WHERE state='booked' AND order_id IN (${valid.map(() => '?').join(',')})`).bind(...valid));
  return Object.fromEntries(rows.map((r) => [r.order_id, r.status || 'Created']));
}

// Save Bosta's status; a delivered parcel marks the order delivered.
export async function saveBostaStatus(db, orderId, status) {
  if (!status) return;
  await db.prepare("UPDATE order_bosta SET status=?, updated_at=unixepoch() WHERE order_id=?").bind(status.slice(0, 80), orderId).run();
  if (/deliver/i.test(status) && !/return|fail|out for|not|attempt/i.test(status)) {
    await ensureReturns(db);
    await db.batch([
      db.prepare("UPDATE orders SET status='delivered', updated_at=unixepoch() WHERE id=? AND status='shipped'").bind(orderId),
      db.prepare(`INSERT INTO order_deliveries (order_id, delivered_at) SELECT id, updated_at FROM orders
        WHERE id=? AND status='delivered' ON CONFLICT (order_id) DO NOTHING`).bind(orderId),
    ]);
  }
}

// Every 15 minutes: refresh Bosta status for parcels still on the way.
export async function syncBostaOrders(env) {
  if (!bostaReady(env)) return;
  await ensureBostaOrders(env.DB);
  const rows = await all(env.DB.prepare(`SELECT b.order_id, b.tracking FROM order_bosta b JOIN orders o ON o.id=b.order_id
    WHERE b.state='booked' AND o.status='shipped' ORDER BY b.updated_at LIMIT 20`));
  for (const row of rows) {
    const d = await bostaDelivery(env, row.tracking);
    if (d && !d.error) {
      await env.DB.prepare('UPDATE order_bosta SET raw=? WHERE order_id=?').bind(d.raw, row.order_id).run();
      await saveBostaStatus(env.DB, row.order_id, d.state);
    }
  }
}
