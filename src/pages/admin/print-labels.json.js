import { env } from 'cloudflare:workers';
import { currentUser } from '../../lib/auth.js';
import { formData } from '../../lib/http.js';
import { bostaAirwayBill, labelData, markPrinted, markStuck, recordPrints } from '../../lib/order-prints.js';

const headers = { 'Cache-Control': 'private, no-store' };
const denied = () => Response.json({ error: 'Sign in to your workspace.' }, { status: 401, headers });

// GET ?id=... returns Bosta's airway bill (base64 PDF) for one order.
// GET ?id=...&id=...&details=1 returns order details for a plain label.
export async function GET(context) {
  if (!await currentUser(env, context, 'admin')) return denied();
  const ids = context.url.searchParams.getAll('id');
  if (context.url.searchParams.has('details')) return Response.json({ labels: await labelData(env.DB, ids) }, { headers });
  try {
    return Response.json({ awb: await bostaAirwayBill(env, ids[0]) }, { headers });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not get the airway bill.' }, { status: error?.status || 400, headers });
  }
}

// POST id=...&id=... counts one successful print for each order.
export async function POST(context) {
  if (!await currentUser(env, context, 'admin')) return denied();
  try {
    const form = await formData(context.request);
    if (form.get('op') === 'log') {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS printer_log (at INTEGER NOT NULL DEFAULT (unixepoch()), event TEXT NOT NULL, detail TEXT NOT NULL)`).run();
      await env.DB.batch([
        env.DB.prepare('INSERT INTO printer_log (event, detail) VALUES (?, ?)').bind(String(form.get('event') ?? '').slice(0, 40), String(form.get('detail') ?? '').slice(0, 3000)),
        env.DB.prepare('DELETE FROM printer_log WHERE at < unixepoch() - 14*86400'),
      ]);
      return Response.json({ ok: true }, { headers });
    }
    if (form.get('op') === 'printed') return Response.json({ printed: await markPrinted(env.DB, String(form.get('id') ?? ''), form.get('on') === '1') }, { headers });
    if (form.get('op') === 'stuck') return Response.json({ printed: await markStuck(env.DB, String(form.get('id') ?? ''), form.get('on') === '1') }, { headers });
    return Response.json({ printed: await recordPrints(env.DB, form.getAll('id')) }, { headers });
  } catch (error) {
    return Response.json({ error: error?.message || 'Could not record the print.' }, { status: error?.status || 400, headers });
  }
}
