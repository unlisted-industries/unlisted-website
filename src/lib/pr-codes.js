import migration from '../../migrations/0019_pr_codes.sql?raw';
import { all } from './db.js';
import { splitFinanceSql } from './finance-schema.js';
import { ensureOffers } from './offer-schema.js';
import { quantityValue, StoreError, textValue } from './http.js';

// PR order codes. Each one is a 100% discount with one use, delivery free, and a cap on
// pieces per order. A creator places the order herself, so her address and phone arrive
// with it, and cash-on-delivery booking sends it to Bosta with nothing to collect.

const initialized = new WeakMap();

export async function ensurePrCodes(db) {
  if (!initialized.has(db)) {
    const pending = (async () => {
      // validate_order reads the COZY offer tables, so they come first.
      await ensureOffers(db);
      const ready = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='validate_order' AND sql LIKE '%pr_codes%'").first();
      if (!ready) await db.batch(splitFinanceSql(migration).map((sql) => db.prepare(sql)));
    })();
    initialized.set(db, pending);
    pending.catch(() => initialized.delete(db));
  }
  await initialized.get(db);
}

export async function prCode(db, code) {
  if (!code) return null;
  await ensurePrCodes(db);
  return db.prepare('SELECT * FROM pr_codes WHERE code = ?').bind(code).first();
}

// No 0/O or 1/I, so a code read out loud or typed from a screenshot still works.
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return 'PR-' + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export async function createPrCodes(db, form) {
  await ensurePrCodes(db);
  const campaign = textValue(form, 'campaign', 80);
  const creators = textValue(form, 'creators', 4000, false).split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  if (creators.some((name) => name.length > 100)) throw new StoreError('Keep each creator name under 100 characters.');
  const count = creators.length || quantityValue(form.get('count') || '1', 1, 50);
  if (count > 50) throw new StoreError('Create at most 50 codes at a time.');
  const maxItems = quantityValue(form.get('max_items') || '1', 1, 25);
  const days = quantityValue(form.get('valid_days') || '0', 0, 365);
  const endsAt = days ? Math.floor(Date.now() / 1000) + days * 86400 : null;
  const codes = [];
  while (codes.length < count) {
    const code = randomCode();
    if (codes.includes(code) || await db.prepare('SELECT 1 FROM discounts WHERE code = ?').bind(code).first()) continue;
    codes.push(code);
  }
  await db.batch(codes.flatMap((code, i) => [
    db.prepare(`INSERT INTO discounts (code, kind, value, min_subtotal, max_uses, ends_at, active)
      VALUES (?, 'percent', 100, 0, 1, ?, 1)`).bind(code, endsAt),
    db.prepare('INSERT INTO pr_codes (code, campaign, creator, max_items) VALUES (?, ?, ?, ?)')
      .bind(code, campaign, creators[i] ?? '', maxItems),
  ]));
  return codes;
}

export async function setPrCodeActive(db, form) {
  await ensurePrCodes(db);
  const code = textValue(form, 'code', 32).toUpperCase();
  const row = await prCode(db, code);
  if (!row) throw new StoreError('That PR code was not found.');
  if (row.used_at && form.get('active') === '1') throw new StoreError('This PR code was already used once and cannot be turned on again.');
  await db.prepare('UPDATE discounts SET active = ? WHERE code = ?').bind(form.get('active') === '1' ? 1 : 0, code).run();
}

// Codes with the order each one paid for, newest campaigns first.
export async function prCodeList(db) {
  await ensurePrCodes(db);
  return all(db.prepare(`SELECT c.code, c.campaign, c.creator, c.max_items, c.created_at, c.used_at,
      d.active, d.uses, d.ends_at,
      o.id AS order_id, o.id, o.number, o.name, o.phone, o.address, o.city, o.shipping_label, o.status, o.created_at AS ordered_at,
      (SELECT group_concat(i.quantity || ' × ' || i.product_title || ' · ' || i.variant_title, ', ')
        FROM order_items i WHERE i.order_id = o.id) AS items
    FROM pr_codes c JOIN discounts d ON d.code = c.code
    LEFT JOIN orders o ON o.id = (SELECT id FROM orders WHERE discount_code = c.code ORDER BY created_at LIMIT 1)
    ORDER BY c.created_at DESC, c.campaign, c.code LIMIT 500`));
}
