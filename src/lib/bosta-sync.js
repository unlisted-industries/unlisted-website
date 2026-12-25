import { initializeTables, all } from './db.js';
import { bostaDelivery, ensureBostaOrders, saveBostaRecord } from './bosta-orders.js';
import { caseDetail, ensureRma, manageRma } from './rma.js';
import { ensureExchanges, receiveExchange } from './exchanges.js';

const setup = initializeTables(`
CREATE TABLE IF NOT EXISTS bosta_sync_state (
 id INTEGER PRIMARY KEY, last_run INTEGER, last_ok INTEGER, last_hook INTEGER, pause_until INTEGER NOT NULL DEFAULT 0,
 last_error TEXT NOT NULL DEFAULT '', last_error_at INTEGER);
INSERT OR IGNORE INTO bosta_sync_state(id) VALUES(1);
CREATE TABLE IF NOT EXISTS bosta_sync_parcels (
 tracking TEXT PRIMARY KEY, due INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0, checked INTEGER,
 attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', status TEXT, reference TEXT, event_key TEXT,
 last_hook INTEGER, revision INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS bosta_due ON bosta_sync_parcels(due,lease);
CREATE TABLE IF NOT EXISTS bosta_wallet_cycles (
 cycle_id TEXT PRIMARY KEY, tracking TEXT NOT NULL, deposited INTEGER NOT NULL, collected INTEGER NOT NULL,
 fees INTEGER NOT NULL, net INTEGER NOT NULL, transfer_ref TEXT NOT NULL DEFAULT '', transferred_at INTEGER);
CREATE INDEX IF NOT EXISTS bosta_cycle_tracking ON bosta_wallet_cycles(tracking);
CREATE TABLE IF NOT EXISTS bosta_wallet_statement (
 transaction_id TEXT PRIMARY KEY, occurred_on TEXT NOT NULL, category TEXT NOT NULL, amount INTEGER NOT NULL);
`);

export async function bostaHealth(db) {
  await setup(db);
  const [state, parcels, cycles, entries] = await Promise.all([
    db.prepare('SELECT * FROM bosta_sync_state WHERE id=1').first(),
    all(db.prepare('SELECT tracking,status,checked,error,attempts FROM bosta_sync_parcels ORDER BY tracking')),
    all(db.prepare('SELECT deposited,collected,fees,net,transfer_ref,transferred_at FROM bosta_wallet_cycles ORDER BY deposited DESC')),
    all(db.prepare('SELECT * FROM bosta_wallet_statement ORDER BY occurred_on DESC,amount DESC LIMIT 50')),
  ]);
  const fmt=new Intl.DateTimeFormat('sv-SE',{timeZone:'Africa/Cairo'});
  const byDay=new Map();
  const settlements=new Map();
  for (const cycle of cycles) {
    const day=fmt.format(new Date(cycle.deposited*1000));
    const values=byDay.get(day) || {day,collected:0,fees:0,net:0,transferred:0};
    for (const key of ['collected','fees','net']) values[key]+=cycle[key];
    if(cycle.transfer_ref && cycle.transferred_at) {
      values.transferred+=cycle.net;
      const id=cycle.transfer_ref;
      const entry=settlements.get(id) || {transaction_id:id,occurred_on:fmt.format(new Date(cycle.transferred_at*1000)),category:'Cash-out',amount:0};
      entry.amount-=cycle.net;
      settlements.set(id,entry);
    }
    byDay.set(day,values);
  }
  const dates=[...byDay.values()];
  const ledger=[...entries];
  for(const transfer of settlements.values()) {
    if(!entries.some(e=>e.transaction_id===transfer.transaction_id)) ledger.push(transfer);
  }
  for(const d of dates) {
    for(const [category,amount] of [['Collected Amount Cycles',d.collected],['Bosta Fees',-d.fees]]) {
      if(amount && !entries.some(e=>e.category===category && e.occurred_on===d.day)) {
        ledger.push({transaction_id:'Shipment breakdown',occurred_on:d.day,category,amount});
      }
    }
  }
  ledger.sort((a,b)=>b.occurred_on.localeCompare(a.occurred_on)||b.amount-a.amount);
  return {state,parcels,dates,entries:ledger};
}

async function recordFailure(db, tracking, message, attempts, seconds, pause) {
  const delay = Math.max(seconds || 0, Math.min(3600, 60 * 2 ** Math.min(attempts, 6)));
  await db.batch([
    db.prepare('UPDATE bosta_sync_parcels SET due=unixepoch()+?,lease=0,attempts=attempts+1,error=? WHERE tracking=?')
      .bind(delay,message,tracking),
    db.prepare(`UPDATE bosta_sync_state SET last_error=?,last_error_at=unixepoch(),
      pause_until=max(pause_until,unixepoch()+?) WHERE id=1`).bind(message,pause ? delay : 0),
  ]);
  console.warn('Bosta refresh incomplete', { reason:message });
}

// A single tracking number identifies one parcel across dashboard returns, bookings, hooks and retries.
async function refresh(env, tracking) {
  const db=env.DB;
  const claim=await db.prepare(`UPDATE bosta_sync_parcels SET lease=unixepoch()+120
    WHERE tracking=? AND due<=unixepoch() AND lease<=unixepoch() AND
    (SELECT pause_until FROM bosta_sync_state WHERE id=1)<=unixepoch() RETURNING attempts,revision`).bind(tracking).first();
  if (!claim) return 'skipped';
  try {
    const d=await bostaDelivery(env,tracking);
    if (!d || d.error) {
      const pause=[401,403,429].includes(d?.http);
      await recordFailure(db,tracking,d?.error || 'Missing credential or invalid tracking',claim.attempts,d?.retryAfter || (pause ? 300 : 0),pause);
      return pause ? 'paused' : 'failed';
    }
    const raw=JSON.parse(d.raw), w=d.wallet;
    const order=await db.prepare("SELECT order_id FROM order_bosta WHERE state='booked' AND tracking=?").bind(tracking).first();
    if (order) await saveBostaRecord(db,order.order_id,d);
    await reconcileReturn(env,tracking,d,raw);
    const writes=[
      db.prepare("UPDATE rma_shipments SET status=?,updated_at=unixepoch() WHERE provider='bosta' AND tracking=? AND status<>?")
        .bind(d.status,tracking,d.status),
    ];
    if (w.cycleId) {
      if (!w.deposited || [w.collected,w.fees,w.net].some(v=>v===null)) throw new Error('Incomplete Bosta cash cycle');
      writes.push(db.prepare(`INSERT INTO bosta_wallet_cycles(cycle_id,tracking,deposited,collected,fees,net,transfer_ref,transferred_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(cycle_id) DO UPDATE SET deposited=excluded.deposited,collected=excluded.collected,
        fees=excluded.fees,net=excluded.net,transfer_ref=coalesce(nullif(excluded.transfer_ref,''),transfer_ref),
        transferred_at=coalesce(excluded.transferred_at,transferred_at) WHERE tracking=excluded.tracking`)
        .bind(w.cycleId,tracking,w.deposited,w.collected,w.fees,w.net,w.transferRef,w.transferRef?w.transferredAt:null));
    }
    writes.push(db.prepare(`UPDATE bosta_sync_parcels SET checked=unixepoch(),due=CASE WHEN revision=? THEN unixepoch()+? ELSE 0 END,
      lease=0,error='',attempts=0,status=?,reference=? WHERE tracking=?`) // Bosta's webhook reports changes at once; this is the half-hour fallback.
      .bind(claim.revision,w.transferRef ? 86400 : 1800,d.status,String(raw.businessReference ?? ''),tracking));
    await db.batch(writes);
    return 'ok';
  } catch(e) {
    const reason=e?.message==='Incomplete Bosta cash cycle' ? e.message : 'Bosta record could not be applied to D1';
    await recordFailure(db,tracking,reason,claim.attempts,0,false);
    return 'failed';
  }
}

async function reconcileReturn(env,tracking,d,raw) {
  const db=env.DB;
  const swaps=await all(db.prepare("SELECT * FROM exchanges WHERE tracking=? AND state IN('booked','received')").bind(tracking));
  const shipments=await all(db.prepare("SELECT case_id,direction FROM rma_shipments WHERE provider='bosta' AND tracking=?").bind(tracking));
  if(swaps.length) await db.prepare("UPDATE exchanges SET status=?,updated_at=unixepoch() WHERE tracking=? AND status<>?")
    .bind(d.status,tracking,d.status).run();
  if(swaps.length+shipments.length!==1) return; // A duplicated tracking link needs a single confirmed inventory owner.
  const type=Number(raw.type?.code);
  if(swaps.length) {
    const swap=swaps[0];
    if(d.code!==46 || swap.state!=='booked' || type!==(swap.kind==='exchange'?30:25)) return;
    try { await receiveExchange(db,swap,true); }
    catch(e) {
      if(!/Match each returned item/.test(e.message)) throw e;
      await db.prepare("UPDATE exchanges SET detail=? WHERE id=? AND state='booked'").bind(e.message,swap.id).run();
    }
    return;
  }
  const shipment=shipments[0],c=await caseDetail(db,shipment.case_id);
  if(!c) return;
  const form=new FormData();
  form.set('id',c.id); form.set('version',String(c.version));
  if(shipment.direction==='return' && d.code===46 && [25,30].includes(type) && c.state==='approved') {
    form.set('operation','receive');
    form.set('message','Bosta confirmed return to UNLISTED · '+tracking);
    if(['size','color','changed_mind'].includes(c.reason)) {
      const items=await all(db.prepare(`SELECT r.line_key FROM rma_lines r JOIN variants v ON v.id=r.variant_id
        WHERE r.case_id=? AND r.restocked=0 AND v.inventory IS NOT NULL`).bind(c.id));
      for(const l of items) form.set('restock:'+l.line_key,'on');
    }
    await manageRma(env,'Bosta',form);
  }
  if(shipment.direction==='replacement' && d.delivered && c.kind==='exchange' && c.state==='received') {
    await db.prepare("UPDATE rma_replacements SET state='delivered' WHERE case_id=? AND state='shipped'").bind(c.id).run();
    if(c.payment_verified && c.settlement===0) {
      form.set('operation','complete'); form.set('reference',tracking);
      await manageRma(env,'Bosta',form);
    }
  }
}

export async function queueBostaHook(env,tracking,eventKey) {
  await setup(env.DB);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO bosta_sync_parcels(tracking,event_key,last_hook) VALUES(?,?,unixepoch())
      ON CONFLICT(tracking) DO UPDATE SET due=CASE WHEN attempts=0 THEN 0 ELSE due END,revision=revision+1,
      event_key=excluded.event_key,last_hook=unixepoch() WHERE event_key IS NOT excluded.event_key`).bind(tracking,eventKey),
    env.DB.prepare('UPDATE bosta_sync_state SET last_hook=unixepoch() WHERE id=1'),
  ]);
}

export async function syncBostaOrders(env) {
  const db=env.DB;
  await setup(db);
  await db.prepare('UPDATE bosta_sync_state SET last_run=unixepoch() WHERE id=1').run();
  try {
    if (!env.BOSTA_API_KEY) throw new Error('Missing BOSTA_API_KEY');
    await Promise.all([ensureBostaOrders(db),ensureRma(db),ensureExchanges(db)]);
    await db.prepare(`INSERT OR IGNORE INTO bosta_sync_parcels(tracking)
      SELECT tracking FROM order_bosta WHERE state='booked' AND tracking<>''
      UNION SELECT tracking FROM rma_shipments WHERE provider='bosta' AND tracking<>''
      UNION SELECT tracking FROM exchanges WHERE state IN('booked','received') AND tracking<>''`).run();
    const rows=await all(db.prepare(`SELECT tracking FROM bosta_sync_parcels WHERE due<=unixepoch() AND lease<=unixepoch()
      AND (SELECT pause_until FROM bosta_sync_state WHERE id=1)<=unixepoch() ORDER BY due,tracking LIMIT 10`));
    let ok=0;
    for(const row of rows) {
      const result=await refresh(env,row.tracking);
      if(result==='paused') break;
      if(result==='ok') ok++;
    }
    if(ok) await db.prepare(`UPDATE bosta_sync_state SET last_ok=unixepoch() WHERE id=1 AND
      NOT EXISTS(SELECT 1 FROM bosta_sync_parcels WHERE error<>'' OR checked IS NULL)`).run();
  } catch(e) {
    const reason=e?.message==='Missing BOSTA_API_KEY'?e.message:'Bosta scheduled reconciliation did not complete';
    await db.prepare('UPDATE bosta_sync_state SET last_error=?,last_error_at=unixepoch() WHERE id=1').bind(reason).run();
    throw e;
  }
}

export async function bostaFees(db) {
  await setup(db);
  return all(db.prepare(`SELECT w.*,b.order_id FROM bosta_wallet_cycles w LEFT JOIN order_bosta b ON b.tracking=w.tracking`));
}

export async function processBostaHook(env,tracking) {
  await Promise.all([ensureBostaOrders(env.DB),ensureRma(env.DB),ensureExchanges(env.DB)]);
  return refresh(env,tracking);
}
