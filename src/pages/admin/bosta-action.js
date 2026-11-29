import { env } from 'cloudflare:workers';
import { currentUser } from '../../lib/auth.js';
import { changeBostaArea, sendOrdersToBosta } from '../../lib/bosta-orders.js';
import { formData, formError, seeOther, withStatus } from '../../lib/http.js';

export async function POST(context) {
  if (!await currentUser(env, context, 'admin')) return new Response('Sign-in required', { status: 401 });
  const form = await formData(context.request);
  if (form.get('op') === 'area') {
    const id = String(form.get('id') ?? '');
    const back = /^[0-9a-f]{32}$/.test(id) ? '/admin/orders?order=' + id : '/admin/orders';
    try { await changeBostaArea(env, id, String(form.get('district') ?? '')); return seeOther(withStatus(back, 'saved', '1')); }
    catch (error) { return formError(error, back); }
  }
  try {
    const { booked, failed } = await sendOrdersToBosta(env, form, context.url.origin);
    let to = '/admin/orders';
    if (booked.length) to = withStatus(to, 'bosta', booked.join(' '));
    if (failed.length) to = withStatus(to, 'error', 'Not sent — ' + failed.join(' · ').slice(0, 320));
    return seeOther(to);
  } catch (error) {
    return formError(error, '/admin/orders');
  }
}
