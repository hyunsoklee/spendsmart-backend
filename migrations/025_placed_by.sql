-- 025: who placed a charge in its category by hand.
-- Empty for charges filed by the rules, and for those placed by hand before this.
-- transactions_dated lists its columns from before, so this one is read from
-- transactions itself (spending.js).
ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS placed_by integer REFERENCES users(id) ON DELETE SET NULL;
