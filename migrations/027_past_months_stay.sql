-- 027: a past month stays as it was when a category is removed.
--
-- month_budgets already keeps each month's categories and budgets. This keeps
-- where its charges counted: when a category is removed, its charges from
-- months before this one remember it here, and only category_id, which the
-- rules and averages use from now on, moves on. Not a foreign key: the category
-- itself is gone. Empty for everything else.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS kept_category_id integer;

-- Every charge with the category it counted in at the time. What a month's
-- spending is read from (spending.js, splits.js, monthclose.js).
CREATE OR REPLACE VIEW transactions_then AS
SELECT d.*, COALESCE(x.kept_category_id, d.category_id) AS then_category_id
FROM transactions_dated d
JOIN transactions x ON x.id = d.id;
