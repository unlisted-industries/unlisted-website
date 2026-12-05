import { env } from 'cloudflare:workers';
import { currentUser } from '../../lib/auth.js';
import { formData, formError, seeOther } from '../../lib/http.js';
import { addPr, stockAction } from '../../lib/stocks.js';
import { createPrCodes, setPrCodeActive } from '../../lib/pr-codes.js';

export async function POST(context) {
  const user = await currentUser(env, context, 'admin');
  if (!user) return new Response('Sign-in required', { status: 401 });
  const back = (context.request.headers.get('Referer') ?? '').includes('/admin/marketing') ? '/admin/marketing' : '/admin/finance';
  try {
    const form = await formData(context.request);
    if (form.get('op') === 'pr_codes') {
      const codes = await createPrCodes(env.DB, form);
      return seeOther('/admin/marketing?saved=1&new_codes=' + encodeURIComponent(codes.join(',')) + '#pr-codes');
    }
    if (form.get('op') === 'pr_code_active') {
      await setPrCodeActive(env.DB, form);
      return seeOther('/admin/marketing?saved=1#pr-codes');
    }
    if (form.get('op') === 'pr') {
      await addPr(env.DB, form);
      return seeOther('/admin/marketing?saved=1#pr');
    }
    const project = await stockAction(env.DB, form);
    return seeOther('/admin/finance?stock=' + encodeURIComponent(project) + '&saved=1');
  } catch (error) {
    return formError(error, back);
  }
}
