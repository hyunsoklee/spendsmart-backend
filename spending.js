// spending.js
// This month's spending, read from the transactions table.
// Used by the budget, summary, and transaction-list routes so they always agree.
//
// Part of a charge covered by savings does not count as spending.
//
// A charge belongs to the month it happened (happened_on, defined once in the
// transactions_dated view, migration 010), not the month it posted.

const pool = require('./db');

// The household's home timezone decides when the month rolls over.
// Default for now; later this comes from a household setting.
const DEFAULT_TIME_ZONE = 'America/New_York';

// Shared definitions, $1 is the timezone.
// month:   this month's first day, and the next month's first day.
// charges: every charge that counts, with the day it happened.
const MONTH_CTE = `
  WITH month AS (
    SELECT date_trunc('month', now() AT TIME ZONE $1::text)::date AS start_date,
           (date_trunc('month', now() AT TIME ZONE $1::text) + interval '1 month')::date AS end_date
  ),
  charges AS (
    SELECT *
    FROM transactions_dated
    WHERE excluded = false            -- card payments and transfers don't count
      AND removed_at IS NULL          -- retracted charges don't count
  )`;

async function getBudgetsWithSpent(timeZone = DEFAULT_TIME_ZONE) {
  const { rows } = await pool.query(
    `${MONTH_CTE}
     SELECT b.id, b.category, b.budget, b.is_system, b.icon,
            -- A savings line is negative, so adding it takes off what savings covered.
            COALESCE(SUM(c.amount_cents + COALESCE(l.amount_cents, 0)), 0)::int AS spent_cents
     FROM budgets b
     CROSS JOIN month m
     LEFT JOIN charges c
       ON c.category_id = b.id
      AND c.happened_on >= m.start_date
      AND c.happened_on <  m.end_date
     LEFT JOIN savings_lines l
       ON l.transaction_id = c.id
      AND l.kind = 'charge'
     GROUP BY b.id
     ORDER BY b.is_system, b.sort_order, b.id`,
    [timeZone]
  );

  // spent: whole dollars, the shape the app already expects.
  // spent_cents: exact amount, for screens that want precision later.
  return rows.map((r) => ({ ...r, spent: Math.round(r.spent_cents / 100) }));
}

// This month's charges in one budget category, newest first.
// date is the day the charge happened, so it always matches the month shown.
async function getCategoryTransactions(budgetId, timeZone = DEFAULT_TIME_ZONE) {
  const { rows } = await pool.query(
    `${MONTH_CTE}
     SELECT t.id,
            to_char(t.happened_on, 'YYYY-MM-DD') AS date,
            COALESCE(t.merchant_name, t.raw_description, 'Unknown') AS merchant,
            t.amount_cents,
            t.pending,
            t.category_source,
            t.provider_category AS kind,
            t.split_user_id,          -- null = Shared
            u.name AS split_name,     -- null = Shared
            a.name AS card_name,
            a.mask AS card_mask,
            -- What savings covered, and from which target. 0 and null when none.
            COALESCE(-l.amount_cents, 0)::int AS savings_cents,
            l.target_id AS savings_target_id,
            st.name AS savings_target_name
     FROM charges t
     CROSS JOIN month m
     JOIN accounts a ON a.id = t.account_id
     LEFT JOIN users u ON u.id = t.split_user_id
     LEFT JOIN savings_lines l ON l.transaction_id = t.id AND l.kind = 'charge'
     LEFT JOIN savings_targets st ON st.id = l.target_id
     WHERE t.category_id = $2
       AND t.happened_on >= m.start_date
       AND t.happened_on <  m.end_date
     ORDER BY t.happened_on DESC, t.id DESC`,
    [timeZone, budgetId]
  );
  return rows;
}

module.exports = { getBudgetsWithSpent, getCategoryTransactions, DEFAULT_TIME_ZONE };
