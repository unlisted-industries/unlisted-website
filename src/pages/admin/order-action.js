import { env } from 'cloudflare:workers';
import { currentUser } from '../../lib/auth.js';
import { formData, formError, seeOther } from '../../lib/http.js';
import { createManualOrder } from '../../lib/manual-orders.js';

// Creates an order typed in by the owner and books it on Bosta.
export async function POST(context) {
  const user = await currentUser(env, context, 'admin');
  if (!user) return new Response('Sign-in required', { status: 401 });
  let back = '/admin/new-order';
  try {
    const form = await formData(context.request);
    if (form.get('kind') === 'pr') back += '?pr=1';
    const order = await createManualOrder(env, form, context.url.origin);
    return seeOther(form.get('kind') === 'pr' ? '/admin/marketing?created=pr#pr' : '/admin/orders?order=' + order.id);
  } catch (error) {
    return formError(error, back);
  }
}
