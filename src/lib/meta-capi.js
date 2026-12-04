// Meta Conversions API: sends Purchase from the server so orders are counted even when the
// browser pixel is blocked. Uses the same event IDs as the browser pixel, so Meta de-duplicates.
// Turned on by the META_CAPI_TOKEN secret (Events Manager → dataset → Settings → Conversions API).
import { initializeTables } from './db.js';

export const pixelId = '2193064114941333';
const ensureContext = initializeTables('CREATE TABLE IF NOT EXISTS meta_order_context (order_id TEXT PRIMARY KEY, ip TEXT, ua TEXT, fbp TEXT, fbc TEXT, url TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()))');
const ensureStatus = initializeTables('CREATE TABLE IF NOT EXISTS meta_capi_status (event TEXT PRIMARY KEY, ok INTEGER NOT NULL, status INTEGER, message TEXT, at INTEGER NOT NULL DEFAULT (unixepoch()))');

// Keeps the latest Meta answer per event type so the owner can see whether the Conversions API works.
async function recordStatus(env, event, response) {
  try {
    let message = null;
    if (!response.ok) {
      const data = await response.clone().json().catch(() => ({}));
      message = String(data.error?.error_user_msg ?? data.error?.message ?? 'HTTP ' + response.status).slice(0, 300);
    } else if (Math.random() > 0.1) return;
    await ensureStatus(env.DB);
    await env.DB.prepare('INSERT INTO meta_capi_status (event, ok, status, message, at) VALUES (?, ?, ?, ?, unixepoch()) ON CONFLICT(event) DO UPDATE SET ok = excluded.ok, status = excluded.status, message = excluded.message, at = excluded.at')
      .bind(event, response.ok ? 1 : 0, response.status, message).run();
  } catch { /* Tracking never blocks shopping. */ }
}

async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function egyptPhone(phone) {
  let digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '20' + digits.slice(1);
  return digits;
}

export async function saveOrderContext(env, context, orderId) {
  if (!env.META_CAPI_TOKEN) return;
  try {
    await ensureContext(env.DB);
    const cookie = (name) => context.cookies.get(name)?.value ?? null;
    await env.DB.prepare('INSERT OR IGNORE INTO meta_order_context (order_id, ip, ua, fbp, fbc, url) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(orderId, context.request.headers.get('CF-Connecting-IP'), context.request.headers.get('User-Agent')?.slice(0, 400) ?? null,
        cookie('_fbp'), cookie('_fbc'), context.request.headers.get('Referer')?.slice(0, 400) ?? null).run();
  } catch { /* Tracking never blocks checkout. */ }
}

export async function sendPurchase(env, { id, eventId, value, email, phone, name, city, contentIds = [], numItems = 1 }) {
  if (!env.META_CAPI_TOKEN) return false;
  try {
    await ensureContext(env.DB);
    const ctx = await env.DB.prepare('SELECT * FROM meta_order_context WHERE order_id = ?').bind(id).first() ?? {};
    const [first, ...rest] = String(name ?? '').trim().toLowerCase().split(/\s+/);
    const user = {
      em: email ? [await hash(String(email).trim().toLowerCase())] : undefined,
      ph: phone ? [await hash(egyptPhone(phone))] : undefined,
      fn: first ? [await hash(first)] : undefined,
      ln: rest.length ? [await hash(rest.join(' '))] : undefined,
      ct: city ? [await hash(String(city).toLowerCase().replace(/[^a-z]/g, ''))] : undefined,
      country: [await hash('eg')],
      client_ip_address: ctx.ip ?? undefined, client_user_agent: ctx.ua ?? undefined,
      fbp: ctx.fbp ?? undefined, fbc: ctx.fbc ?? undefined,
    };
    const response = await fetch('https://graph.facebook.com/v21.0/' + pixelId + '/events?access_token=' + encodeURIComponent(env.META_CAPI_TOKEN), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ data: [{
        event_name: 'Purchase', event_time: Math.floor(Date.now() / 1000), event_id: eventId, action_source: 'website',
        event_source_url: (env.PAYMENT_ORIGIN ?? 'https://unlisted-shop.com') + '/checkout', user_data: user,
        custom_data: { currency: 'EGP', value: Math.round(value) / 100, content_ids: contentIds, content_type: 'product', num_items: numItems },
      }] }),
    });
    await recordStatus(env, 'Purchase', response);
    return response.ok;
  } catch { return false; }
}

export async function sendOrderPurchase(env, order) {
  if (!env.META_CAPI_TOKEN || !order) return false;
  const lines = (await env.DB.prepare('SELECT variant_id, quantity FROM order_items WHERE order_id = ?').bind(order.id).all()).results;
  return sendPurchase(env, { id: order.id, eventId: 'order-' + order.id, value: order.total, email: order.email, phone: order.phone,
    name: order.name, city: order.city, contentIds: lines.map((l) => l.variant_id), numItems: lines.reduce((n, l) => n + l.quantity, 0) });
}

// Sends one test-only event (test_event_code), which Meta keeps out of ads reporting, to prove the key can send.
export async function checkCapi(env, code = 'TEST' + Math.floor(Math.random() * 1e5)) {
  if (!env.META_CAPI_TOKEN) return { ok: false, message: 'META_CAPI_TOKEN is not set.' };
  try {
    const r = await fetch('https://graph.facebook.com/v21.0/' + pixelId + '/events?access_token=' + encodeURIComponent(env.META_CAPI_TOKEN), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ test_event_code: code, data: [{ event_name: 'PageView', event_time: Math.floor(Date.now() / 1000), action_source: 'website',
        event_source_url: 'https://unlisted-shop.com/', user_data: { client_ip_address: '41.0.0.1', client_user_agent: 'UNLISTED connection check' } }] }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.events_received === 1) return { ok: true, message: 'Conversions API works: Meta accepted a test event (code ' + code + ').' };
    return { ok: false, message: 'Meta refused the event: ' + String(data.error?.error_user_msg ?? data.error?.message ?? 'HTTP ' + r.status).slice(0, 200) };
  } catch { return { ok: false, message: 'Meta did not answer.' }; }
}

// Server copy of the browser PageView (same event ID, so Meta de-duplicates the pair).
export async function sendPageView(env, context, { id, url }) {
  if (!env.META_CAPI_TOKEN) return false;
  const ua = context.request.headers.get('User-Agent') ?? '';
  if (!ua || /bot|crawl|spider|preview|headless|lighthouse/i.test(ua)) return false;
  const cookie = (name) => context.cookies.get(name)?.value || undefined;
  let fbc = cookie('_fbc');
  const clickId = url.searchParams.get('fbclid');
  if (!fbc && clickId) fbc = 'fb.1.' + Date.now() + '.' + clickId.slice(0, 500);
  try {
    const response = await fetch('https://graph.facebook.com/v21.0/' + pixelId + '/events?access_token=' + encodeURIComponent(env.META_CAPI_TOKEN), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ data: [{
        event_name: 'PageView', event_time: Math.floor(Date.now() / 1000), event_id: id, action_source: 'website',
        event_source_url: url.href.slice(0, 1000),
        user_data: { client_ip_address: context.request.headers.get('CF-Connecting-IP') ?? undefined, client_user_agent: ua.slice(0, 400), fbp: cookie('_fbp'), fbc },
      }] }),
    });
    await recordStatus(env, 'PageView', response);
    return response.ok;
  } catch { return false; }
}
