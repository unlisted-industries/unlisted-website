-- Fold-over 599, hoodie 440 and straight-leg sweatpants 440. The higher price stays as the crossed-out price.
-- applied_offers keeps this to one run, so later price edits in the dashboard are never overwritten.
CREATE TABLE IF NOT EXISTS applied_offers (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL DEFAULT (unixepoch()));
UPDATE variants SET compare_at=max(price,coalesce(compare_at,0)), price=59900
WHERE product_id IN (SELECT id FROM products WHERE handle='cozy-fold-over-waist-sweatpants-grey')
  AND price>59900 AND NOT EXISTS (SELECT 1 FROM applied_offers WHERE name='winter-2026');
UPDATE variants SET compare_at=max(price,coalesce(compare_at,0)), price=44000
WHERE product_id IN (SELECT id FROM products WHERE handle IN ('cozy-hoodie-grey','cozy-straight-leg-sweats-grey'))
  AND price>44000 AND NOT EXISTS (SELECT 1 FROM applied_offers WHERE name='winter-2026');
INSERT OR IGNORE INTO applied_offers(name) VALUES('winter-2026');
-- The set costs the same as its two pieces, so it is never dearer than buying them separately.
DROP VIEW IF EXISTS cozy_offer_terms;
CREATE VIEW cozy_offer_terms AS
SELECT unixepoch('2026-11-27T00:00:00+02:00') AS starts_at,
       unixepoch('2026-11-29T00:00:00+02:00') AS ends_at,
       44900 AS sale_price, 44000 AS hoodie_set_price, 44000 AS sweats_set_price;
