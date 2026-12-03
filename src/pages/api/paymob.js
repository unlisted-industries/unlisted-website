import { env } from 'cloudflare:workers';
import { readBody, StoreError } from '../../lib/http.js';
import { sendReceipt } from '../../lib/checkout.js';
import { paymentOrigin, recordCapture, verifyPaymob } from '../../lib/paymob.js';
import { recordSandboxCapture } from '../../lib/paymob-sandbox.js';
import { recordDepositCapture } from '../../lib/preorder-deposit.js';
import { sendOrderPurchase } from '../../lib/meta-capi.js';
import { autoSendOrders } from '../../lib/bosta-orders.js';

export async function POST({ request, url, locals }) {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) {
    return new Response('Unsupported content type', { status: 415 });
  }
  let message;
  try {
    const chunks = await readBody(request, 128 * 1024);
    message = JSON.parse(await new Blob(chunks).text());
  } catch (error) {
    return new Response('Invalid callback', { status: error instanceof StoreError ? error.status : 400 });
  }
  if (message?.type !== 'TRANSACTION' || !message.obj) return new Response(null, { status: 204 });
  if (!await verifyPaymob(message.obj, url.searchParams.get('hmac'), env.PAYMOB_HMAC_SECRET)) {
    return new Response('Invalid signature', { status: 401 });
  }
  try {
    if (url.searchParams.has('sandbox')) {
      await recordSandboxCapture(env, url.origin, url.searchParams.get('sandbox'), message.obj);
      return new Response(null, { status: 204 });
    }
    if (url.searchParams.has('deposit')) {
      await recordDepositCapture(env, url.searchParams.get('deposit'), message.obj);
      return new Response(null, { status: 204 });
    }
    const order = await recordCapture(env, message.obj);
    if (order) {
      await sendReceipt(env, order, paymentOrigin(env) ?? url.origin); await sendOrderPurchase(env, order);
      // Paid card orders are booked on Bosta right away; the scheduled run retries anything missed.
      const booking = autoSendOrders(env, paymentOrigin(env) ?? url.origin, order.id).catch(() => console.error('Bosta booking will retry'));
      if (locals?.cfContext) locals.cfContext.waitUntil(booking); else await booking;
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    return new Response('Callback could not be processed', { status: error instanceof StoreError ? error.status : 503 });
  }
}
