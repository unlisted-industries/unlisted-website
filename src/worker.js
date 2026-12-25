import { ensureWorkspace } from './lib/workspace-schema.js';
import { deliverOrderNotifications } from './lib/order-notifications.js';
import { deliverDepositNotifications } from './lib/preorder-deposit.js';
import { syncRmaTracking } from './lib/rma-providers.js';
import { syncBostaOrders } from './lib/bosta-sync.js';
import { applyQueuedAreaFixes,autoSendOrders,cacheBostaAreas } from './lib/bosta-orders.js';
import { deliverRmaMail } from './lib/rma.js';
import astro from '@astrojs/cloudflare/entrypoints/server';
import { runFinanceAutomation } from './lib/finance-automation.js';
import { expireOldData } from './lib/maintenance.js';
import { ensureOffers } from './lib/offer-schema.js';
import { runExchanges } from './lib/exchanges.js';

export { OwnerPasswordHasher } from './lib/owner-password-hasher.js';

export default {
  fetch: astro.fetch,
  async scheduled(event, env) {
    await ensureWorkspace(env.DB);
    try { await ensureOffers(env.DB); } catch (error) { console.error('Offer update incomplete', { type: error?.name }); }
    const results = await Promise.allSettled([deliverRmaMail(env), syncRmaTracking(env), syncBostaOrders(env), applyQueuedAreaFixes(env), cacheBostaAreas(env), expireOldData(env.DB), runFinanceAutomation(env, new Date(event.scheduledTime)), deliverOrderNotifications(env), deliverDepositNotifications(env), runExchanges(env), autoSendOrders(env)]);
    for (const result of results) if (result.status === 'rejected') console.error('Scheduled maintenance incomplete', { type: result.reason?.name });
  },
};
