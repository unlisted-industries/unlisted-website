UPDATE products
SET description = REPLACE(description, 'a fold-over waist, two front pockets and two back pockets.', 'a fold-over waist and two front pockets.')
WHERE handle = 'cozy-fold-over-waist-sweatpants-grey';
