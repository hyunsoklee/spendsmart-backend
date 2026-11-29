-- 009_savings_for_charges.sql
-- A line in the savings record can belong to one charge: the amount of
-- that charge covered by savings. One such line per charge at most.

ALTER TABLE savings_lines
  ADD COLUMN IF NOT EXISTS transaction_id INTEGER
  REFERENCES transactions(id) ON DELETE CASCADE;

CREATE UNIQUE INDEX IF NOT EXISTS savings_lines_one_per_charge
  ON savings_lines (transaction_id) WHERE kind = 'charge';