DROP VIEW IF EXISTS cozy_offer_terms;
CREATE VIEW cozy_offer_terms AS
SELECT unixepoch('2026-11-27T00:00:00+02:00') AS starts_at,
       unixepoch('2026-11-29T00:00:00+02:00') AS ends_at,
       44900 AS sale_price, 49513 AS hoodie_set_price, 45387 AS sweats_set_price;
