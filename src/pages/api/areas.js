import { env } from 'cloudflare:workers';
import { checkoutAreas } from '../../lib/bosta-orders.js';

// Bosta's areas for one governorate, for the checkout area list.
export async function GET({ url }) {
  const code = String(url.searchParams.get('governorate') ?? '').slice(0, 60);
  const areas = /^[\w-]+$/.test(code) ? await checkoutAreas(env.DB, code) : [];
  return new Response(JSON.stringify({ areas }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
}
