import { env } from 'cloudflare:workers';
import { bostaReady, webhookKey } from '../../lib/bosta-orders.js';
import { queueBostaHook, processBostaHook } from '../../lib/bosta-sync.js';

export async function POST({request,url,locals}) {
  const key=request.headers.get('X-Bosta-Token') || url.searchParams.get('key');
  if (!bostaReady(env) || key!==await webhookKey(env)) return new Response('Not found',{status:404});
  let data;
  try { data=await request.json(); } catch { return new Response('Expected JSON',{status:400}); }
  const tracking=String(data?.trackingNumber ?? data?.tracking_number ?? '');
  if (!/^[\w-]{4,40}$/.test(tracking)) return new Response('Missing tracking number',{status:422});
  const eventKey=JSON.stringify([data?.timeStamp??null,data?.state??null,data?._id??null]).slice(0,300);
  await queueBostaHook(env,tracking,eventKey);
  const work=processBostaHook(env,tracking);
  if (locals?.cfContext) locals.cfContext.waitUntil(work);
  else await work;
  return Response.json({queued:true},{status:202});
}
