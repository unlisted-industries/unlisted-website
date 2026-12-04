import { env } from 'cloudflare:workers';
import { currentUser } from '../../lib/auth.js';
import { formData, formError, seeOther, withStatus, StoreError } from '../../lib/http.js';
import { bookExchange, chosenLines, createExchange, manageExchange, orderWithSizes, ensureExchanges } from '../../lib/exchanges.js';

export async function POST(context) {
  if (!await currentUser(env, context, 'admin')) return new Response('Sign-in required', { status: 401 });
  let back = '/admin/returns';
  try {
    const form = await formData(context.request);
    const op = String(form.get('op') || '');
    if (/^[0-9a-f]{32}$/.test(String(form.get('id') || ''))) back += '?exchange=' + form.get('id');
    if (op === 'create') {
      await ensureExchanges(env.DB);
      const order = await orderWithSizes(env.DB, { sql: 'o.number=?', values: [Number(String(form.get('order') || '').replace(/\D/g, ''))] });
      if (!order) throw new StoreError('Order not found.');
      const kind = form.get('kind') === 'return' ? 'return' : 'exchange';
      const fee = Math.round(Number(form.get('fee') || 0) * 100);
      if (!Number.isFinite(fee) || fee < 0 || fee > 500000) throw new StoreError('Check the fee.');
      const id = await createExchange(env, order, { kind, lines: chosenLines(order, form, kind), fee, note: String(form.get('note') || '').trim(), source: 'owner', queue: true });
      back = '/admin/returns?exchange=' + id;
      const tracking = await bookExchange(env, id);
      return seeOther(withStatus(back, 'booked', tracking));
    }
    const result = await manageExchange(env, form);
    return seeOther(result ? withStatus(back, 'booked', result) : withStatus(back, 'saved', '1'));
  } catch (error) {
    return formError(error, back);
  }
}
