import { all, isToken, makeToken, sha256, unixNow } from './db.js';
import { StoreError } from './http.js';

// Trusted owner devices. A device is added once with a one-time link; after that it
// opens the dashboard with no password. The device key lives in an HttpOnly cookie
// that is renewed on use, so it does not run out while the device keeps being used.
export const deviceCookie = 'unlisted_device';
const cookieAge = 400 * 86400; // browsers cap cookie lifetime at 400 days

const ready = new WeakSet();
export async function ensureAdminDevices(db) {
  if (ready.has(db)) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS admin_devices (
      id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), last_seen INTEGER NOT NULL DEFAULT (unixepoch()))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS admin_device_links (
      digest TEXT PRIMARY KEY, name TEXT NOT NULL, expires_at INTEGER NOT NULL)`),
  ]);
  ready.add(db);
}

function setDeviceCookie(context, value) {
  context.cookies.set(deviceCookie, value, {
    path: '/admin', maxAge: cookieAge, httpOnly: true, sameSite: 'lax', secure: context.url.protocol === 'https:',
  });
}

// Returns the owner email for a trusted device cookie, or null.
export async function deviceOwner(env, context) {
  const raw = context.cookies.get(deviceCookie)?.value;
  if (!isToken(raw, 32)) return null;
  await ensureAdminDevices(env.DB);
  const device = await env.DB.prepare('SELECT id, email, last_seen FROM admin_devices WHERE digest = ?').bind(await sha256(raw)).first();
  if (!device) return null;
  if (unixNow() - device.last_seen > 86400) {
    await env.DB.prepare('UPDATE admin_devices SET last_seen = unixepoch() WHERE id = ?').bind(device.id).run();
    try { setDeviceCookie(context, raw); } catch { /* headers already sent; renewed next visit */ }
  }
  return device.email;
}

export async function createDeviceLink(db, name, hours = 24) {
  await ensureAdminDevices(db);
  const raw = makeToken(32);
  await db.prepare('INSERT INTO admin_device_links (digest, name, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256(raw), String(name).slice(0, 60), unixNow() + hours * 3600).run();
  return raw;
}

export async function trustDevice(env, context, raw, email) {
  if (!isToken(raw, 32)) throw new StoreError('This device link is not valid. Ask for a new one.');
  await ensureAdminDevices(env.DB);
  const digest = await sha256(raw);
  const link = await env.DB.prepare('DELETE FROM admin_device_links WHERE digest = ? AND expires_at > unixepoch() RETURNING name')
    .bind(digest).first();
  if (!link) throw new StoreError('This device link expired or was already used. Ask for a new one.');
  const key = makeToken(32);
  await env.DB.prepare('INSERT INTO admin_devices (id, email, name, digest) VALUES (?, ?, ?, ?)')
    .bind(makeToken(16), email, link.name, await sha256(key)).run();
  setDeviceCookie(context, key);
}

export async function listDevices(db) {
  await ensureAdminDevices(db);
  return all(db.prepare('SELECT id, name, created_at, last_seen FROM admin_devices ORDER BY created_at'));
}

export async function removeDevice(db, id) {
  if (!isToken(id, 16)) throw new StoreError('Choose a device.');
  await ensureAdminDevices(db);
  await db.prepare('DELETE FROM admin_devices WHERE id = ?').bind(id).run();
}
