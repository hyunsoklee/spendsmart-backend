-- 015_late_charges_linked_cards.sql
-- A late charge counts in the month it arrives only if its card was already
-- linked when its month closed. History from a card linked after the close
-- stays in the month it happened and does not change that month's record.
CREATE OR REPLACE VIEW transactions_dated AS
SELECT t.*,
       COALESCE(t.authorized_date, p.date, t.date) AS happened_on,
       CASE
         WHEN mc.closed_at IS NOT NULL
          AND a.created_at <= mc.closed_at
          AND COALESCE(p.created_at, t.created_at) > mc.closed_at
           THEN (COALESCE(p.created_at, t.created_at) AT TIME ZONE household_time_zone())::date
         ELSE COALESCE(t.authorized_date, p.date, t.date)
       END AS counted_on
FROM transactions t
JOIN accounts a ON a.id = t.account_id
LEFT JOIN transactions p ON p.id = t.pending_of_id
LEFT JOIN month_closes mc
  ON mc.month = date_trunc('month', COALESCE(t.authorized_date, p.date, t.date))::date;
