export const hoodieHandle = 'cozy-hoodie-grey';
export const sweatsHandle = 'cozy-straight-leg-sweats-grey';
export const cozyHandles = [hoodieHandle, sweatsHandle];
export const saleStartsAt = Date.parse('2026-11-27T00:00:00+02:00');
export const saleEndsAt = Date.parse('2026-11-29T00:00:00+02:00');
export const salePrice = 44900;
export const setRegularPrice = 104800;
export const setPrice = 94900;

export function blackFridayActive(now = Date.now()) {
  return now >= saleStartsAt && now < saleEndsAt;
}

export function offerPrice(handle, price, now = Date.now()) {
  return cozyHandles.includes(handle) && blackFridayActive(now) ? salePrice : price;
}

export function offerDiscountLabel(original, current) {
  if (current == null || current >= original || original <= 0) return '';
  // Round up to the next multiple of 5 so badges read cleanly (33.4% -> 35%).
  const percentage = Math.ceil((original - current) * 100 / original / 5) * 5;
  return percentage ? percentage + '% OFF' : '';
}

// Hoodie or sweatpants alone in the cart: price of adding the matching piece as a COZY set.
export function setUpgrade(single, matchRegularPrice) {
  if (!single || single.quantity !== 1 || !matchRegularPrice) return null;
  const addPrice = setPrice - single.price;
  const save = single.regular_price + matchRegularPrice - setPrice;
  return addPrice > 0 && save > 0 && addPrice < matchRegularPrice ? { addPrice, save } : null;
}
