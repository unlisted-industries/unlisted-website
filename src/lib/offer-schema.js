import migration from '../../migrations/0015_cozy_offers.sql?raw';
import setPriceMigration from '../../migrations/0018_cozy_set_949.sql?raw';
import { setPrice } from './offers.js';
import { splitFinanceSql } from './finance-schema.js';
import { ensureRma } from './rma.js';

const initialized = new WeakMap();

export async function ensureOffers(db) {
  if (!initialized.has(db)) {
    const pending = (async () => {
      const ready = await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='order_cozy_sets' AND type='table'").first();
      if (!ready) {
        await ensureRma(db);
        await db.batch(splitFinanceSql(migration).map(sql => db.prepare(sql)));
      }
      const terms = await db.prepare('SELECT hoodie_set_price + sweats_set_price AS price FROM cozy_offer_terms').first();
      if (terms?.price !== setPrice) await db.batch(splitFinanceSql(setPriceMigration).map(sql => db.prepare(sql)));
    })();
    initialized.set(db, pending);
    pending.catch(() => initialized.delete(db));
  }
  await initialized.get(db);
}
