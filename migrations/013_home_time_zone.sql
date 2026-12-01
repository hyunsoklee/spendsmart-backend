-- 013_home_time_zone.sql
-- The household's home timezone: when its month rolls over and when a month
-- closes. One per household, since it shares one budget month. Travelling
-- does not change it. It does not decide which month a charge is in: banks
-- send a charge's date with no time.

ALTER TABLE household_settings
  ADD COLUMN time_zone TEXT NOT NULL DEFAULT 'America/New_York';

CREATE OR REPLACE FUNCTION household_time_zone() RETURNS text AS $$
  SELECT COALESCE((SELECT time_zone FROM household_settings WHERE id = 1), 'America/New_York')
$$ LANGUAGE sql STABLE;

-- "This month" now follows the household's timezone (was New York, migration 011).
CREATE OR REPLACE FUNCTION current_budget_month() RETURNS date AS $$
  SELECT date_trunc('month', now() AT TIME ZONE household_time_zone())::date
$$ LANGUAGE sql STABLE;
