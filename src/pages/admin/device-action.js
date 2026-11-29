import { env } from 'cloudflare:workers';
import { adminEmails, currentUser, limitRequest } from '../../lib/auth.js';
import { createDeviceLink, removeDevice, trustDevice } from '../../lib/admin-devices.js';
import { formData, formError, seeOther, StoreError, textValue, withStatus } from '../../lib/http.js';

export async function POST(context) {
  let destination = '/admin/devices';
  try {
    const form = await formData(context.request);
    const op = form.get('op');
    if (op === 'trust') {
      destination = '/admin/device';
      await limitRequest(env.DB, context.request, 'device:trust', { limit: 12 });
      const [email] = adminEmails(env);
      if (!email) throw new StoreError('Owner access is not set up.', 503);
      await trustDevice(env, context, form.get('token'), email);
      return seeOther('/admin');
    }
    if (!await currentUser(env, context, 'admin')) return new Response('Sign-in required', { status: 401 });
    if (op === 'add') {
      const token = await createDeviceLink(env.DB, textValue(form, 'name', 60));
      return seeOther(withStatus('/admin/devices', 'link', token));
    }
    if (op === 'remove') {
      await removeDevice(env.DB, form.get('id'));
      return seeOther('/admin/devices?saved=1');
    }
    throw new StoreError('Choose a valid action.');
  } catch (error) {
    return formError(error, destination);
  }
}
