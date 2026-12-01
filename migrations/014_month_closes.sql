-- 014_month_closes.sql
-- Closing a month: its record, where its savings went, who has seen it, and
-- the rule for charges that arrive after their month has closed.

-- The first month that closes. Months before it are never closed.
ALTER TABLE household_settings
  ADD COLUMN counting_from DATE NOT NULL DEFAULT '2026-11-01'
  CHECK (EXTRACT(DAY FROM counting_from) = 1);

-- One row per closed month. Amounts in cents.
CREATE TABLE month_closes (
  month           DATE PRIMARY KEY CHECK (EXTRACT(DAY FROM month) = 1),
  closed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  budget_cents    INTEGER NOT NULL,                              -- the month's budgets, from its copy
  spent_cents     INTEGER NOT NULL,                              -- what counted as spending
  planned_cents   INTEGER NOT NULL,                              -- its planned savings
  saved_cents     INTEGER NOT NULL CHECK (saved_cents >= 0),     -- added to savings: planned left + bonus
  over_cents      INTEGER NOT NULL CHECK (over_cents >= 0),      -- overspend beyond planned savings
  from_flex_cents INTEGER NOT NULL DEFAULT 0 CHECK (from_flex_cents >= 0),
  to_choose_cents INTEGER NOT NULL DEFAULT 0 CHECK (to_choose_cents >= 0),  -- waiting for targets to be chosen
  uncovered_cents INTEGER NOT NULL DEFAULT 0 CHECK (uncovered_cents >= 0),  -- more than savings held
  confirmed_at    TIMESTAMPTZ,
  confirmed_by    INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- Who has seen a month's sheet, so each partner sees it once.
CREATE TABLE month_close_seen (
  month   DATE NOT NULL REFERENCES month_closes(month) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (month, user_id)
);

-- A line from a close says which month it came from; other lines never do.
ALTER TABLE savings_lines ADD COLUMN month DATE;
ALTER TABLE savings_lines ADD CONSTRAINT savings_lines_month_kind
  CHECK ((kind = 'month') = (month IS NOT NULL));

-- The view gains counted_on: the month a charge counts in. Usually the day it
-- happened. A charge that first appeared (as pending, if it ever was) after its
-- month closed counts on the day it appeared instead, so a closed month stays
-- closed. happened_on stays as it was, for showing the charge's own date.
CREATE OR REPLACE VIEW transactions_dated AS
SELECT t.*,
       COALESCE(t.authorized_date, p.date, t.date) AS happened_on,
       CASE
         WHEN mc.closed_at IS NOT NULL AND COALESCE(p.created_at, t.created_at) > mc.closed_at
           THEN (COALESCE(p.created_at, t.created_at) AT TIME ZONE household_time_zone())::date
         ELSE COALESCE(t.authorized_date, p.date, t.date)
       END AS counted_on
FROM transactions t
LEFT JOIN transactions p ON p.id = t.pending_of_id
LEFT JOIN month_closes mc
  ON mc.month = date_trunc('month', COALESCE(t.authorized_date, p.date, t.date))::date;
