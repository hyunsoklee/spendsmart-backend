-- 021_splits.sql
-- Each person's share of a category's budget, and gifts between shares.
--
-- budget_shares: a category's personal shares as planned now. A category
-- with no rows has no split. Shared is never stored: it is the category's
-- budget less the shares of people still in the household.
--
-- month_shares: each month's copy of the shares, saved whenever they change,
-- like month_budgets. share_months lists the months a copy was saved for, so
-- a month whose splits were all removed still reads as "no splits".
--
-- share_gifts: part of one person's share given to another for one month.
-- No OK needed. The person receiving it may react once with an emoji.

CREATE TABLE budget_shares (
  budget_id integer NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  user_id   integer NOT NULL REFERENCES users(id),
  amount    integer NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (budget_id, user_id)
);

CREATE TABLE month_shares (
  month     date NOT NULL CHECK (EXTRACT(day FROM month) = 1),
  budget_id integer NOT NULL,
  user_id   integer NOT NULL,
  amount    integer NOT NULL,
  PRIMARY KEY (month, budget_id, user_id)
);

CREATE TABLE share_months (
  month date PRIMARY KEY CHECK (EXTRACT(day FROM month) = 1)
);

CREATE FUNCTION save_month_shares() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  m date := current_budget_month();
BEGIN
  DELETE FROM month_shares WHERE month = m;
  INSERT INTO month_shares (month, budget_id, user_id, amount)
  SELECT m, budget_id, user_id, amount FROM budget_shares;
  INSERT INTO share_months (month) VALUES (m) ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE TRIGGER budget_shares_save_month
  AFTER INSERT OR UPDATE OR DELETE ON budget_shares
  FOR EACH STATEMENT EXECUTE FUNCTION save_month_shares();

CREATE FUNCTION shares_for_month(target date) RETURNS SETOF month_shares
  LANGUAGE sql STABLE AS $$
  SELECT * FROM month_shares
  WHERE month = (SELECT max(month) FROM share_months WHERE month <= target)
$$;

CREATE TABLE share_gifts (
  id           serial PRIMARY KEY,
  month        date NOT NULL CHECK (EXTRACT(day FROM month) = 1),
  budget_id    integer NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  from_user    integer NOT NULL REFERENCES users(id),
  to_user      integer NOT NULL REFERENCES users(id),
  amount       integer NOT NULL CHECK (amount > 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  reaction     text,
  reacted_at   timestamptz,
  to_seen_at   timestamptz,   -- the person receiving it reacted or closed the card
  from_seen_at timestamptz,   -- the giver tapped Got it on the reaction
  CHECK (from_user <> to_user)
);
CREATE INDEX share_gifts_month ON share_gifts (month, budget_id);
