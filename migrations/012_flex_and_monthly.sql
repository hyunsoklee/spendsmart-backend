-- 012_flex_and_monthly.sql
-- Flex savings: unrestricted savings, kept as one special entry among the
-- targets, so it has the same record of lines (and counts in Total saved,
-- Use savings and Change amount set aside the same way).
-- Each month: an optional amount a target receives when a month closes.

ALTER TABLE savings_targets ADD COLUMN is_flex BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE savings_targets ADD COLUMN monthly_cents INTEGER
  CHECK (monthly_cents IS NULL OR (monthly_cents >= 0 AND monthly_cents <= 1000000000));

-- Only one Flex savings.
CREATE UNIQUE INDEX savings_targets_one_flex ON savings_targets (is_flex) WHERE is_flex;

-- Flex savings has no goal, no category and no monthly amount.
ALTER TABLE savings_targets ADD CONSTRAINT savings_targets_flex_plain
  CHECK (NOT is_flex OR (goal_cents = 0 AND budget_id IS NULL AND monthly_cents IS NULL));

-- Flex savings itself, starting at $0, listed after every target.
INSERT INTO savings_targets (name, goal_cents, is_flex, sort_order)
VALUES ('Flex', 0, true, 2000000000);
