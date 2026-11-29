import { env } from 'cloudflare:workers';
import { bostaReady, refreshBostaOrder, webhookKey } from '../../lib/bosta-orders.js';

// Bosta posts here when a delivery changes. The body is only a hint: the record is
// re-read from Bosta with our key, so a forged call cannot change any order.
export async function POST({ request, url }) {
  if (!bostaReady(env) || url.searchParams.get('key') !== await webhookKey(env)) return new Response('Not found', { status: 404 });
  let body = {};
  try { body = await request.json(); } catch {}
  const tracking = String(body.trackingNumber ?? body.tracking_number ?? '').slice(0, 40);
  const row = /^\w{4,40}$/.test(tracking)
    ? await env.DB.prepare("SELECT order_id FROM order_bosta WHERE tracking=? AND state='booked'").bind(tracking).first() : null;
  if (row) await refreshBostaOrder(env, row.order_id);
  return Response.json({ ok: true });
}
