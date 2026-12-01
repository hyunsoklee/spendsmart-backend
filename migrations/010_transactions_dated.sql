-- 010_transactions_dated.sql
-- One definition of the day a charge happened, used wherever the app asks
-- "which month does this charge belong to".
--
-- happened_on: the authorized date; otherwise the date of the pending charge
-- it replaced; otherwise the posted date. A pending charge keeps its month
-- when it posts.
--
-- Note: t.* is fixed when the view is created. A later migration that adds a
-- column to transactions must re-run CREATE OR REPLACE VIEW to include it.

CREATE OR REPLACE VIEW transactions_dated AS
SELECT t.*,
       COALESCE(t.authorized_date, p.date, t.date) AS happened_on
FROM transactions t
LEFT JOIN transactions p ON p.id = t.pending_of_id;
