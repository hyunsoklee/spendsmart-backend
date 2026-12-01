-- 011_month_budgets.sql
-- A copy of each month's budgets and planned savings, so a past month is
-- judged against what was set for it, not against today's numbers.
--
-- How it stays current: whenever budgets or planned savings change, a trigger
-- rewrites the current month's copy. When a new month starts, the old month's
-- copy is no longer touched, so it keeps the numbers the month ended with.
-- A month with no changes has no copy of its own and uses the latest earlier
-- one (budgets_for_month and planned_savings_for_month below).

-- The household's budget month. Same timezone as DEFAULT_TIME_ZONE in
-- spending.js; when households get their own timezone, this changes too.
CREATE OR REPLACE FUNCTION current_budget_month() RETURNS date AS $$
  SELECT date_trunc('month', now() AT TIME ZONE 'America/New_York')::date
$$ LANGUAGE sql STABLE;

CREATE TABLE month_budgets (
  month      DATE        NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
  budget_id  INTEGER     NOT NULL,   -- no link to budgets: a removed category keeps its history
  category   VARCHAR(50) NOT NULL,
  icon       VARCHAR(40) NOT NULL,
  is_system  BOOLEAN     NOT NULL,
  sort_order INTEGER     NOT NULL,
  budget     INTEGER     NOT NULL,
  PRIMARY KEY (month, budget_id)
);

CREATE TABLE month_plans (
  month           DATE    PRIMARY KEY CHECK (EXTRACT(DAY FROM month) = 1),
  planned_savings INTEGER NOT NULL CHECK (planned_savings >= 0)
);

-- Rewrite this month's copy of the budgets after any change to them.
CREATE OR REPLACE FUNCTION save_month_budgets() RETURNS trigger AS $$
DECLARE
  m date := current_budget_month();
BEGIN
  DELETE FROM month_budgets WHERE month = m;
  INSERT INTO month_budgets (month, budget_id, category, icon, is_system, sort_order, budget)
  SELECT m, id, category, icon, is_system, sort_order, budget FROM budgets;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER budgets_save_month
AFTER INSERT OR UPDATE OR DELETE ON budgets
FOR EACH STATEMENT EXECUTE FUNCTION save_month_budgets();

-- Record this month's planned savings after any change to it.
CREATE OR REPLACE FUNCTION save_month_plan() RETURNS trigger AS $$
BEGIN
  INSERT INTO month_plans (month, planned_savings)
  VALUES (current_budget_month(), NEW.planned_savings)
  ON CONFLICT (month) DO UPDATE SET planned_savings = EXCLUDED.planned_savings;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER household_settings_save_month
AFTER INSERT OR UPDATE ON household_settings
FOR EACH ROW EXECUTE FUNCTION save_month_plan();

-- Any month's budgets: its own copy, or the latest earlier one.
CREATE OR REPLACE FUNCTION budgets_for_month(target date) RETURNS SETOF month_budgets AS $$
  SELECT * FROM month_budgets
  WHERE month = (SELECT max(month) FROM month_budgets WHERE month <= target)
$$ LANGUAGE sql STABLE;

-- Any month's planned savings: its own, or the latest earlier one.
CREATE OR REPLACE FUNCTION planned_savings_for_month(target date) RETURNS integer AS $$
  SELECT planned_savings FROM month_plans
  WHERE month = (SELECT max(month) FROM month_plans WHERE month <= target)
$$ LANGUAGE sql STABLE;

-- Start now: today's numbers become this month's copy.
INSERT INTO month_budgets (month, budget_id, category, icon, is_system, sort_order, budget)
SELECT current_budget_month(), id, category, icon, is_system, sort_order, budget FROM budgets;

INSERT INTO month_plans (month, planned_savings)
SELECT current_budget_month(), planned_savings FROM household_settings WHERE id = 1;
