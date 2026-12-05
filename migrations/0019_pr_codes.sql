-- PR order codes: one-time codes that make a creator's whole order free, delivery included.
-- Each code is also a row in discounts (100%, one use), so the existing usage counting applies.
CREATE TABLE IF NOT EXISTS pr_codes (
  code TEXT PRIMARY KEY REFERENCES discounts(code),
  campaign TEXT NOT NULL,
  creator TEXT NOT NULL DEFAULT '',
  max_items INTEGER NOT NULL DEFAULT 1 CHECK (max_items BETWEEN 1 AND 25),
  used_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS pr_codes_campaign ON pr_codes(campaign, created_at DESC);

-- A PR code is spent by its first order for good: a later cancellation or refund
-- gives the use back to ordinary codes, but the PR code stays switched off.
DROP TRIGGER IF EXISTS spend_pr_code;
CREATE TRIGGER spend_pr_code AFTER INSERT ON orders WHEN NEW.discount_code IN (SELECT code FROM pr_codes) BEGIN
  UPDATE pr_codes SET used_at = coalesce(used_at, unixepoch()) WHERE code = NEW.discount_code;
  UPDATE discounts SET active = 0 WHERE code = NEW.discount_code;
END;

DROP TRIGGER IF EXISTS keep_pr_code_spent;
CREATE TRIGGER keep_pr_code_spent BEFORE UPDATE OF active ON discounts
WHEN NEW.active = 1 AND EXISTS (SELECT 1 FROM pr_codes WHERE code = NEW.code AND used_at IS NOT NULL) BEGIN
  SELECT RAISE(ABORT, 'PR code already used');
END;

DROP TRIGGER IF EXISTS validate_order;
CREATE TRIGGER validate_order BEFORE INSERT ON orders BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM store_settings WHERE id=1 AND checkout_enabled=1
      AND (CASE NEW.payment_method WHEN 'cod' THEN cod_enabled ELSE card_enabled END=1
        OR (NEW.payment_method='cod' AND NEW.total=0 AND EXISTS(SELECT 1 FROM pr_codes WHERE code=NEW.discount_code)))
  ) THEN RAISE(ABORT, 'checkout disabled') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM shipping_rates WHERE code=NEW.shipping_code AND label=NEW.shipping_label
      AND (amount=NEW.shipping OR (NEW.shipping=0 AND EXISTS(SELECT 1 FROM pr_codes WHERE code=NEW.discount_code)))
      AND active=1
  ) THEN RAISE(ABORT, 'shipping changed') END;
  SELECT CASE WHEN NEW.discount_code IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM discounts WHERE code=NEW.discount_code AND active=1
      AND min_subtotal<=NEW.subtotal AND (max_uses IS NULL OR uses<max_uses)
      AND (starts_at IS NULL OR starts_at<=unixepoch()) AND (ends_at IS NULL OR ends_at>unixepoch())
      AND NEW.discount=min(NEW.subtotal,CASE kind WHEN 'percent' THEN NEW.subtotal*value/100 ELSE value END)
      AND (EXISTS(SELECT 1 FROM rma_credit WHERE code=NEW.discount_code)
        OR NOT EXISTS(SELECT 1 FROM cart_offer_items WHERE cart_id=NEW.cart_id AND offer=1))
  ) THEN RAISE(ABORT, 'discount changed') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM pr_codes WHERE code=NEW.discount_code
      AND (used_at IS NOT NULL OR NEW.total<>0 OR max_items<(SELECT coalesce(sum(quantity),0) FROM cart_offer_items WHERE cart_id=NEW.cart_id))
  ) THEN RAISE(ABORT, 'discount changed') END;
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM carts WHERE id=NEW.cart_id AND version=NEW.cart_version)
    OR NOT EXISTS(SELECT 1 FROM cart_offer_items WHERE cart_id=NEW.cart_id)
    OR EXISTS(SELECT 1 FROM cart_offer_items WHERE cart_id=NEW.cart_id AND (available<>1 OR inventory IS NULL))
    OR NEW.subtotal<>(SELECT sum(quantity*price) FROM cart_offer_items WHERE cart_id=NEW.cart_id)
    THEN RAISE(ABORT, 'cart changed') END;
END;
