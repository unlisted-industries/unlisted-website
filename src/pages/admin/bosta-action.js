import { env } from 'cloudflare:workers';
import { currentUser } from '../../lib/auth.js';
import { sendOrdersToBosta } from '../../lib/bosta-orders.js';
import { formData, formError, seeOther, withStatus } from '../../lib/http.js';

export async function POST(context) {
  if (!await currentUser(env, context, 'admin')) return new Response('Sign-in required', { status: 401 });
  try {
    const { booked, failed } = await sendOrdersToBosta(env, await formData(context.request));
    let to = '/admin/orders';
    if (booked.length) to = withStatus(to, 'bosta', booked.join(' '));
    if (failed.length) to = withStatus(to, 'error', 'Not sent — ' + failed.join(' · ').slice(0, 320));
    return seeOther(to);
  } catch (error) {
    return formError(error, '/admin/orders');
  }
}
