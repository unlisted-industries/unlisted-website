import { all, initializeTables } from './db.js';
import { StoreError } from './http.js';
import { ensureReturns } from './returns.js';
import { telegramSend } from './order-notifications.js';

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
const cityAliases = { '6thofoctober': 'giza', 'sheikhzayed': 'giza', 'helwan': 'cairo', 'قاهره': 'cairo', 'جيزه': 'giza', 'اسكندريه': 'alexandria' };
// Spelling-proof key for governorate names (Beni Suef / Bani Suif, Faiyum / Fayoum, Qalyubia / Kalyubia).
const skel = (v) => norm(v).replace(/q/g, 'k').replace(/(al|el)/g, '').replace(/[aeiouyw]/g, '').replace(/(.)\1+/g, '$1');
const cityKeys = (v) => { const k = norm(v); return [k, cityAliases[k], skel(v), cityAliases[k] && skel(cityAliases[k])].filter(Boolean); };
const districtAliases = { masrgedida: 'heliopolis', misrgadida: 'heliopolis', مصرالجديده: 'heliopolis', maadigedida: 'newmaadi', maadigadida: 'newmaadi' };

async function bostaGet(env, path) {
  const r = await fetch('https://app.bosta.co/api/v2' + path, { headers: { Authorization: env.BOSTA_API_KEY }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new StoreError('Bosta lookup failed (HTTP ' + r.status + ').');
  return r.json();
}

// Exact name matches only. A loose guess books the parcel to the wrong area, which is
// worse than leaving the area for Bosta to resolve from the customer's own words.
const pick = (list, wanted) => {
  const keys = wanted.map(norm).filter(Boolean).flatMap((k) => [k, cityAliases[k], districtAliases[k]].filter(Boolean));
  return list.find((x) => x.keys.some((k) => keys.includes(k)));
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
        ? d.districts.map((x) => ({ id: x.districtId || x._id || x.id, label: (x.districtName || x.name) + (d.zoneName && d.zoneName !== (x.districtName || x.name) ? ' — ' + d.zoneName : ''), keys: names(x) }))
        : [{ id: d.districtId || d._id || d.id, label: d.districtName || d.name, keys: names(d) }])
        .filter((x) => x.id && x.label).sort((a, b) => a.label.localeCompare(b.label)));
    }
    const options = districts.get(city.id);
    // The customer's area field only; a city-level word (Cairo, Giza) is not an area.
    const match = cityAliases[norm(order.city)] || norm(order.city) === norm(city.name) ? null : pick(options, [order.city]);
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

export function deliveryPayload(env, o, city, districtId, webhookUrl = '') {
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
    ...(webhookUrl ? { webhookUrl } : {}),
    notes: 'UNLISTED order #' + (o.number ?? o.id),
  };
}

// Returns { booked: [numbers], failed: ['#n: reason'] }.
export async function sendOrdersToBosta(env, form, origin = '') {
  if (!bostaReady(env)) throw new StoreError('Bosta is not connected. Add BOSTA_API_KEY in Cloudflare.');
  const db = env.DB;
  const orders = await ordersForBosta(db, form.getAll('id').map(String));
  if (!orders.length) throw new StoreError('Select at least one order.');
  const areas = bostaLookup(env);
  const hook = origin.startsWith('https://') ? origin + '/api/bosta-webhook?key=' + await webhookKey(env) : '';
  const booked = [], failed = [];
  for (const o of orders) {
    const label = '#' + (o.number ?? o.id.slice(0, 8));
    if (!canSend(o)) { failed.push(label + ': already sent or not ready'); continue; }
    let city, districtId = String(form.get('zone_' + o.id) ?? '').slice(0, 100);
    // The area the customer chose at checkout, from Bosta's own list.
    const saved = await orderArea(db, o.id);
    districtId ||= saved?.district_id ?? '';
    if (saved?.city_id && districtId === saved.district_id) city = { id: saved.city_id, name: saved.city };
    else {
      try { const found = await areas(o); city = found.city; districtId ||= found.match ?? ''; }
      catch (e) { failed.push(label + ': ' + e.message); continue; }
    }
    if (!city) { failed.push(label + ': Bosta does not know “' + o.shipping_label + '”'); continue; }
    const claim = await db.prepare(`INSERT INTO order_bosta (order_id, state) VALUES (?, 'running')
      ON CONFLICT (order_id) DO NOTHING RETURNING order_id`).bind(o.id).first();
    if (!claim) { failed.push(label + ': already sent'); continue; }
    try {
      const book = async (url) => {
        try {
          const r = await fetch('https://app.bosta.co/api/v2/deliveries?apiVersion=1', {
            method: 'POST', headers: { Authorization: env.BOSTA_API_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify(deliveryPayload(env, o, city, districtId, url)), signal: AbortSignal.timeout(15000),
          });
          return [r, await r.json().catch(() => ({}))];
        } catch { throw new Error('no answer'); }
      };
      let [r, data] = await book(hook);
      // Retry a rejected callback URL only when the account-level webhook and background poll can still track the booking.
      if (hook && r.status >= 400 && r.status < 500 && /webhook/i.test(JSON.stringify(data))) [r, data] = await book('');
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
          .bind(String(body._id || ''), tracking, [10, 11, 20].includes(Number(body.state?.code ?? 10)) ? 'Waiting for confirmation' : stateLabels[Number(body.state?.code)] ?? 'Waiting for confirmation', o.id),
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

// New orders go to Bosta on their own, with no owner step: a cash-on-delivery order right after
// checkout, a card order once it is paid, and anything missed on the next scheduled run. Orders
// placed before this started are left for the owner. A refused order is retried twice, then left
// for the owner with one Telegram alert.
const ensureAuto = initializeTables(`CREATE TABLE IF NOT EXISTS bosta_auto (
  order_id TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
CREATE TABLE IF NOT EXISTS bosta_auto_settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`);

export async function autoSendOrders(env, origin = '', orderId = null) {
  const result = { booked: [], failed: [] };
  if (!bostaReady(env)) return result;
  const db = env.DB;
  await ensureBostaOrders(db);
  await ensureAuto(db);
  await db.prepare("INSERT OR IGNORE INTO bosta_auto_settings (key, value) VALUES ('since', unixepoch()), ('enabled', 1)").run();
  const settings = Object.fromEntries((await all(db.prepare('SELECT key, value FROM bosta_auto_settings'))).map((r) => [r.key, r.value]));
  if (!settings.enabled) return result;
  const rows = await all(db.prepare(`SELECT o.id, o.number FROM orders o
      LEFT JOIN order_bosta b ON b.order_id=o.id LEFT JOIN bosta_auto a ON a.order_id=o.id
    WHERE o.created_at >= ? AND o.status IN ('new','confirmed') AND o.tracking='' AND b.order_id IS NULL
      AND (o.payment_status='paid' OR (o.payment_status='unpaid'
        AND coalesce((SELECT method FROM order_payment_choices WHERE order_id=o.id), o.payment_method)='cod'))
      AND coalesce(a.attempts,0) < 3 AND coalesce(a.next_at,0) <= unixepoch() AND (? IS NULL OR o.id=?)
    ORDER BY o.created_at LIMIT 10`).bind(settings.since, orderId, orderId));
  const base = origin || env.PAYMENT_ORIGIN || '';
  for (const row of rows) {
    // Claim the attempt first, so checkout and the scheduled run never send the same order together.
    const claim = await db.prepare(`INSERT INTO bosta_auto (order_id, attempts, next_at) VALUES (?, 1, unixepoch()+900)
      ON CONFLICT (order_id) DO UPDATE SET attempts=attempts+1, next_at=unixepoch()+900*(attempts+1), updated_at=unixepoch()
      WHERE bosta_auto.next_at <= unixepoch() RETURNING attempts`).bind(row.id).first();
    if (!claim) continue;
    const form = new FormData();
    form.append('id', row.id);
    let sent;
    try { sent = await sendOrdersToBosta(env, form, base); }
    catch (e) { sent = { booked: [], failed: ['#' + row.number + ': ' + e.message] }; }
    result.booked.push(...sent.booked);
    if (!sent.failed.length) { await db.prepare("UPDATE bosta_auto SET error='' WHERE order_id=?").bind(row.id).run(); continue; }
    const why = sent.failed.join(' · ').slice(0, 300);
    result.failed.push(why);
    await db.prepare('UPDATE bosta_auto SET error=? WHERE order_id=?').bind(why, row.id).run();
    if (claim.attempts === 1) {
      await telegramSend(env, `UNLISTED · ⚠️ ORDER NOT SENT TO BOSTA\n${why}\n\nChoose the area and send it: https://unlisted-shop.com/admin/bosta?id=${row.id}`).catch(() => {});
    }
  }
  return result;
}

// Bosta's dashboard wording for its state codes.
const stateLabels = {
  10: 'New', 11: 'New', 20: 'New', 21: 'Picked up', 22: 'Picked up', 23: 'Picked up', 24: 'In transit', 25: 'In transit',
  30: 'In transit', 40: 'Out for delivery', 41: 'Out for delivery', 45: 'Delivered', 46: 'Returned to you', 47: 'Exception',
  48: 'Cancelled', 49: 'Cancelled', 60: 'Returned to stock', 100: 'Lost', 101: 'Damaged', 102: 'Investigation',
  103: 'Awaiting your action', 104: 'Archived', 105: 'On hold',
};
const confirmLabels = { confirmed: 'Confirmed', pending: 'No response', cancelled: 'Cancelled by customer', rescheduled: 'Rescheduled' };
const title = (v) => String(v || '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

// The fields the owner needs, read from Bosta's delivery record.
export function bostaSummary(d) {
  if (!d || typeof d !== 'object') return null;
  const code = Number(d.state?.code);
  const delivered = code === 45;
  const done = (d.timeline ?? []).filter((t) => t.done).at(-1)?.value;
  const confirm = d.confirmationStatus?.value ?? d.whatsAppLastMileActions?.orderStatus ?? '';
  // Bosta keeps every created parcel at "Pickup requested" until the courier collects it, so
  // before pickup show the customer's confirmation. (Bosta's "AWB printed" flag is set by any
  // download of the bill, including the dashboard's own, so it is not used as "printed".)
  const printed = Boolean(d.latestAWBPrintDate || d.awbPrintCount);
  const waiting = [10, 11, 20].includes(code) || (!code && !done);
  const status = waiting
    ? (confirm === 'confirmed' ? 'Confirmed' : confirm === 'cancelled' ? 'Cancelled by customer' : 'Waiting for confirmation')
    : code === 47 && Number(d.state?.lastExceptionCode) === 3 ? 'Rescheduled'
    : stateLabels[code] ?? (done ? title(done) : d.state?.value ?? 'New');
  const name = (v) => typeof v === 'string' ? v : v?.name ?? v?.nameAr ?? '';
  const a = d.dropOffAddress ?? {};
  const wallet = walletEvidence(d.wallet);
  return {
    status, delivered, code, printed, printedAt: d.latestAWBPrintDate ?? '', awbPrints: d.awbPrintCount ?? (printed ? 1 : 0),
    whatsapp: confirm ? (confirmLabels[confirm] ?? title(confirm)) : '',
    attempts: (d.attemptsCount ?? d.numberOfAttempts ?? 0) + '/3',
    payment: !d.cod ? 'No cash to collect' : delivered ? (wallet.transferRef ? 'Transfer reported by Bosta' : 'Collected by Bosta') : [46, 48, 49].includes(code) ? 'Not collected' : 'In progress',
    cod: d.cod ?? 0,
    city: name(a.city), districtId: a.district?._id ?? '',
    type: name(d.type) || d.type?.value || '',
    address: [a.firstLine, name(a.district) || a.districtName, name(a.zone), name(a.city)].filter(Boolean).join(' · '),
  };
}

// Cash cycles are deposits into the courier wallet. A scheduled cash-out is not a transfer.
export function walletEvidence(wallet) {
  const cycle = wallet?.cashCycle;
  const payout = wallet?.cashout;
  const cents = (value) => /^-?\d+(?:\.\d{1,2})?$/.test(String(value)) ? Math.round(Number(value) * 100) : null;
  const epoch = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Math.floor(Date.parse(v) / 1000) : null;
  const transferredAt = epoch(payout?.transaction_date);
  const reference = payout?.transaction_id;
  return { cycleId: String(cycle?._id ?? ''), deposited: epoch(cycle?.deposited_at),
    collected: cents(cycle?.cod), fees: cents(cycle?.bosta_fees), net: cents(cycle?.deposited_amt),
    transferRef: transferredAt && reference ? String(reference) : '', transferredAt };
}

// Bosta's current record for a booked order.
export async function bostaDelivery(env, tracking, timeout = 8000) {
  if (!bostaReady(env) || !/^[\w-]{4,40}$/.test(tracking ?? '')) return null;
  try {
    const r = await fetch('https://app.bosta.co/api/v2/deliveries/business/' + encodeURIComponent(tracking),
      { headers: { Authorization: env.BOSTA_API_KEY }, signal: AbortSignal.timeout(timeout) });
    if (!r.ok) {
      const retry = r.headers.get('Retry-After');
      const seconds = /^\d+$/.test(retry || '') ? Number(retry) : Math.ceil((Date.parse(retry) - Date.now()) / 1000);
      return { error: 'Bosta HTTP ' + r.status, http: r.status, retryAfter: seconds > 0 ? seconds : 0 };
    }
    const response = await r.json();
    const d = response?.data;
    if (response.success === false || !d?.state?.code || (d.trackingNumber && String(d.trackingNumber) !== tracking))
      return { error: 'Invalid Bosta delivery response' };
    // Keep the saved record small: the activity log only matters for how many times the label was printed.
    const { log, pricing, pickupAddress, returnAddress, holder, insurancePlanInfo, ...keep } = d;
    keep.awbPrintCount = Array.isArray(log) ? log.filter((x) => x?.actionType === 'AWB_PRINTING_LOG').length : 0;
    // Keep valid JSON. Cutting a response in the middle loses the status and wallet on the next read.
    return { ...bostaSummary(keep), raw: JSON.stringify(keep), wallet: walletEvidence(keep.wallet),
      deliveryTime: Date.parse(keep.state?.deliveryTime) / 1000 || null };
  } catch { return { error: 'Bosta did not answer.' }; }
}

// Latest Bosta summary per order, from the last saved record.
export async function bostaStatuses(db, ids) {
  await ensureBostaOrders(db);
  const valid = ids.filter((id) => /^[0-9a-f]{32}$/.test(id));
  if (!valid.length) return {};
  const rows = await all(db.prepare(`SELECT order_id, status, raw FROM order_bosta WHERE state='booked' AND order_id IN (${valid.map(() => '?').join(',')})`).bind(...valid));
  return Object.fromEntries(rows.map((r) => {
    let d = null; try { d = JSON.parse(r.raw || 'null'); } catch {}
    return [r.order_id, bostaSummary(d) ?? { status: r.status || 'New', whatsapp: '', payment: 'In progress', attempts: '0/3' }];
  }));
}

// Save Bosta's record. Delivered by Bosta = order delivered and the cash collected.
export async function saveBostaRecord(db, orderId, d) {
  if (!d || d.error || !d.status) return;
  const update = db.prepare('UPDATE order_bosta SET status=?, raw=?, updated_at=unixepoch() WHERE order_id=?').bind(d.status, d.raw, orderId);
  if (d.delivered) {
    await ensureReturns(db);
    await db.batch([update,
      db.prepare("UPDATE orders SET status='delivered', updated_at=unixepoch() WHERE id=? AND status IN ('new','confirmed','shipped')").bind(orderId),
      db.prepare(`INSERT INTO order_deliveries (order_id, delivered_at) SELECT id, coalesce(?,updated_at) FROM orders
        WHERE id=? AND status='delivered' ON CONFLICT (order_id) DO NOTHING`).bind(d.deliveryTime && Math.floor(d.deliveryTime),orderId),
      db.prepare(`UPDATE orders SET payment_status='paid', updated_at=unixepoch() WHERE id=? AND status='delivered' AND payment_status='unpaid' AND total=? AND total>0
        AND coalesce((SELECT method FROM order_payment_choices WHERE order_id=orders.id), payment_method)='cod'`).bind(orderId, Math.round(Number(d.cod)*100)),
    ]);
  } else await update.run();
}

export async function refreshBostaOrder(env, orderId, timeout = 8000) {
  const row = await env.DB.prepare("SELECT tracking FROM order_bosta WHERE order_id=? AND state='booked'").bind(orderId).first();
  if (!row) return null;
  const d = await bostaDelivery(env, row.tracking, timeout);
  await saveBostaRecord(env.DB, orderId, d);
  return d;
}

// Bosta calls this on every status change; we re-read the record from Bosta itself.
export async function webhookKey(env) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('bosta-webhook:' + env.BOSTA_API_KEY));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
}

// Bosta's own area list, kept in the database so checkout and area fixes need no Bosta call.
async function ensureAreaCache(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS bosta_areas (district_id TEXT PRIMARY KEY, city_id TEXT NOT NULL, city TEXT NOT NULL,
    zone TEXT NOT NULL DEFAULT '', zone_ar TEXT NOT NULL DEFAULT '', district TEXT NOT NULL, district_ar TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`).run();
  // Which Bosta city each store governorate belongs to.
  await db.prepare(`CREATE TABLE IF NOT EXISTS bosta_rate_cities (rate_code TEXT PRIMARY KEY, city_id TEXT NOT NULL, city TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`).run();
}

export async function cacheBostaAreas(env, force = false) {
  if (!bostaReady(env)) return;
  const db = env.DB;
  await ensureAreaCache(db);
  const rates = await all(db.prepare(`SELECT r.code, r.label FROM shipping_rates r LEFT JOIN bosta_rate_cities m ON m.rate_code=r.code
    WHERE r.active=1 AND (m.rate_code IS NULL OR m.updated_at < unixepoch()-7*86400 OR ?)`).bind(force ? 1 : 0));
  if (!rates.length) return;
  // At most one Bosta lookup round every 15 minutes until every governorate has its areas.
  await ensureAuto(db);
  const tried = await db.prepare("SELECT value FROM bosta_auto_settings WHERE key='areas_tried'").first('value');
  if (!force && tried && tried > Date.now() / 1000 - 900) return;
  await db.prepare("INSERT INTO bosta_auto_settings (key, value) VALUES ('areas_tried', unixepoch()) ON CONFLICT (key) DO UPDATE SET value=excluded.value").run();
  const cities = listOf(await bostaGet(env, '/cities')).map((c) => ({ id: c._id || c.id, name: c.name,
    exact: [c.name, c.nameAr, c.alias, c.code].filter(Boolean).map(norm),
    keys: [c.name, c.nameAr, c.alias, c.code].filter(Boolean).flatMap(cityKeys) }));
  const done = new Set();
  // A few cities per run keeps the five-minute job small; the rest follow on the next runs.
  for (const r of rates) {
    const keys = [r.label, r.code].flatMap(cityKeys);
    // An exact name first, then the spelling-proof key.
    const exact = [r.label, r.code].map(norm).flatMap((k) => [k, cityAliases[k]]).filter(Boolean);
    const c = cities.find((x) => x.exact.some((k) => exact.includes(k)))
      ?? cities.find((x) => x.keys.some((k) => keys.includes(k)));
    if (!c?.id) continue;
    if (!done.has(c.id)) {
      if (done.size >= 6) break;
      let raw = [];
      try { raw = listOf(await bostaGet(env, '/cities/' + encodeURIComponent(c.id) + '/districts')); } catch { continue; }
      const rows = raw.flatMap((z) => Array.isArray(z.districts)
        ? z.districts.map((x) => [x.districtId || x._id || x.id, c.id, c.name, z.zoneName || '', z.zoneOtherName || z.zoneNameAr || '', x.districtName || x.name, x.districtOtherName || x.nameAr || ''])
        : [[z.districtId || z._id || z.id, c.id, c.name, z.zoneName || '', '', z.districtName || z.name, z.districtOtherName || z.nameAr || '']])
        .filter((row) => row[0] && row[5]);
      if (!rows.length) continue;
      for (let i = 0; i < rows.length; i += 50) await db.batch(rows.slice(i, i + 50).map((row) => db.prepare(`INSERT INTO bosta_areas
        (district_id, city_id, city, zone, zone_ar, district, district_ar) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT (district_id) DO UPDATE SET city_id=excluded.city_id, city=excluded.city, zone=excluded.zone, zone_ar=excluded.zone_ar,
        district=excluded.district, district_ar=excluded.district_ar, updated_at=unixepoch()`).bind(...row.map((v) => String(v)))));
      done.add(c.id);
    }
    await db.prepare(`INSERT INTO bosta_rate_cities (rate_code, city_id, city) VALUES (?,?,?)
      ON CONFLICT (rate_code) DO UPDATE SET city_id=excluded.city_id, city=excluded.city, updated_at=unixepoch()`).bind(r.code, String(c.id), c.name).run();
  }
}

// Checkout: Bosta's areas for one store governorate (empty when Bosta has no list for it yet).
export async function checkoutAreas(db, rateCode) {
  try {
    await ensureAreaCache(db);
    return await all(db.prepare(`SELECT a.district_id AS id, a.district, a.district_ar, a.zone FROM bosta_rate_cities m
      JOIN bosta_areas a ON a.city_id=m.city_id WHERE m.rate_code=? ORDER BY a.zone, a.district`).bind(String(rateCode ?? '')));
  } catch { return []; }
}
export const areaLabel = (a) => a.district + (a.zone && a.zone !== a.district ? ' — ' + a.zone : '');

// The Bosta area each website order was placed with.
export async function ensureOrderAreas(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS order_bosta_areas (order_id TEXT PRIMARY KEY, district_id TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()))`).run();
}
async function orderArea(db, orderId) {
  try {
    return await db.prepare(`SELECT o.district_id, a.city_id, a.city FROM order_bosta_areas o
      LEFT JOIN bosta_areas a ON a.district_id=o.district_id WHERE o.order_id=?`).bind(orderId).first();
  } catch { return null; }
}

async function ensureAreaFixes(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS bosta_area_fixes (order_id TEXT PRIMARY KEY, district_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', detail TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`).run();
}

// Change the drop-off area of a parcel Bosta has not picked up yet.
export async function changeBostaArea(env, orderId, districtId) {
  if (!bostaReady(env)) throw new StoreError('Bosta is not connected.');
  if (!/^[\w-]{4,40}$/.test(districtId ?? '')) throw new StoreError('Choose the Bosta area.');
  const db = env.DB;
  await ensureAreaFixes(db);
  const row = await db.prepare("SELECT b.provider_id, b.raw, o.address FROM order_bosta b JOIN orders o ON o.id=b.order_id WHERE b.order_id=? AND b.state='booked'").bind(orderId).first();
  if (!row?.provider_id) throw new StoreError('This order is not booked with Bosta.');
  let d = {}; try { d = JSON.parse(row.raw || '{}'); } catch {}
  if (Number(d.state?.code) > 20) throw new StoreError('Bosta already picked this parcel up. Change the area in Bosta.');
  const area = await db.prepare('SELECT city, district FROM bosta_areas WHERE district_id=?').bind(districtId).first();
  const dropOffAddress = { firstLine: d.dropOffAddress?.firstLine || row.address, city: area?.city || d.dropOffAddress?.city?.name, districtId };
  const tries = [];
  for (const url of ['https://app.bosta.co/api/v2/deliveries/business/' + row.provider_id, 'https://app.bosta.co/api/v2/deliveries/' + row.provider_id]) {
    let r, data = {};
    try {
      r = await fetch(url, { method: 'PUT', headers: { Authorization: env.BOSTA_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dropOffAddress }), signal: AbortSignal.timeout(15000) });
      data = await r.json().catch(() => ({}));
    } catch { tries.push('no answer'); continue; }
    tries.push(r.status + ' ' + String(data?.message ?? '').slice(0, 120));
    if (r.ok && data.success !== false) {
      await db.prepare(`INSERT INTO bosta_area_fixes (order_id, district_id, state, detail) VALUES (?,?,'done',?)
        ON CONFLICT (order_id) DO UPDATE SET district_id=excluded.district_id, state='done', detail=excluded.detail, updated_at=unixepoch()`)
        .bind(orderId, districtId, tries.join(' | ')).run();
      await refreshBostaOrder(env, orderId);
      return;
    }
    if (r.status !== 404 && r.status !== 405) break;
  }
  await db.prepare(`INSERT INTO bosta_area_fixes (order_id, district_id, state, detail) VALUES (?,?,'failed',?)
    ON CONFLICT (order_id) DO UPDATE SET district_id=excluded.district_id, state='failed', detail=excluded.detail, updated_at=unixepoch()`)
    .bind(orderId, districtId, tries.join(' | ')).run();
  throw new StoreError('Bosta did not accept the new area: ' + tries.at(-1));
}

// Area changes queued in the database are sent to Bosta by the scheduled job.
export async function applyQueuedAreaFixes(env) {
  if (!bostaReady(env)) return;
  await ensureAreaFixes(env.DB);
  const rows = await all(env.DB.prepare("SELECT order_id, district_id FROM bosta_area_fixes WHERE state='pending' LIMIT 10"));
  for (const row of rows) { try { await changeBostaArea(env, row.order_id, row.district_id); } catch { /* recorded as failed */ } }
}

export async function bostaAreaOptions(db, cityName) {
  try {
    return await all(db.prepare('SELECT district_id AS id, district, zone, district_ar FROM bosta_areas WHERE city=? ORDER BY zone, district').bind(cityName));
  } catch { return []; }
}
