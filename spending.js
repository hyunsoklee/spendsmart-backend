// spending.js
// A month's spending, read from the transactions table.
// Used by the budget, summary, and transaction-list routes so they always agree.
//
// Part of a charge covered by savings does not count as spending.
//
// A charge belongs to the month it happened (happened_on, defined once in the
// transactions_dated view, migration 010), not the month it posted.
//
// This month and the twelve before it can be viewed: this month (monthsBack 0),
// last month (1), and so on, back to the household's first month with budgets. A past
// month is judged against its own copy of the budgets (month_budgets,
// migration 011), not today's. Months before last month are for looking only.

const pool = require('./db');

// The household's home timezone decides when the month rolls over and when
// a month closes. It lives in household_settings (migration 013). A copy is
// kept here so every query can use it without waiting: read at start, every
// 10 minutes, and whenever refreshHomeTimeZone() is called after a change.
const DEFAULT_TIME_ZONE = 'America/New_York';
let cachedTimeZone = DEFAULT_TIME_ZONE;

function homeTimeZone() {
  return cachedTimeZone;
}

async function refreshHomeTimeZone() {
  try {
    const { rows } = await pool.query('SELECT time_zone FROM household_settings WHERE id = 1');
    if (rows[0] && rows[0].time_zone) cachedTimeZone = rows[0].time_zone;
  } catch (err) {
    console.error('Could not read the home timezone; keeping', cachedTimeZone);
  }
  return cachedTimeZone;
}

refreshHomeTimeZone();
setInterval(refreshHomeTimeZone, 10 * 60 * 1000).unref();

// How many months can be viewed, this one included: a year back, and so the
// same month last year.
const MONTHS_SHOWN = 13;

// Which month a request asks for: 0 = this month, 1 = last month, and so on.
// A month by name is 'YYYY-MM'. Returns null for anything else, so a route can
// refuse it.
function monthsBackFrom(value) {
  if (value === undefined || value === 'current') return 0;
  if (value === 'last') return 1;
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return null;
  const count = (key) => Number(key.slice(0, 4)) * 12 + Number(key.slice(5));
  const back = count(currentMonthKey()) - count(value);
  return back >= 0 && back < MONTHS_SHOWN ? back : null;
}

// Shared definitions. $1 is the timezone, $2 is monthsBack.
// month:   the chosen month's first day, and the next month's first day.
// charges: every charge that counts, with the day it happened and the
//          category it counted in then (then_category_id, migration 027).
const MONTH_CTE = `
  WITH month AS (
    SELECT s.start_date, (s.start_date + interval '1 month')::date AS end_date
    FROM (SELECT (date_trunc('month', now() AT TIME ZONE $1::text)
                  - make_interval(months => $2::int))::date AS start_date) s
  ),
  charges AS (
    SELECT *
    FROM transactions_then
    WHERE excluded = false            -- card payments and transfers don't count
      AND removed_at IS NULL          -- retracted charges don't count
  )`;

// The month as 'YYYY-MM', and its name, in the household's timezone.
function currentMonthKey(timeZone = homeTimeZone()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).format(new Date());
}
function currentMonthName(timeZone = homeTimeZone()) {
  return new Intl.DateTimeFormat('en-US', { timeZone, month: 'long' }).format(new Date());
}

// A budget change says which month it was made for (body.month, 'YYYY-MM').
// If that month has ended since, nothing is saved and the app is told which
// month it is now. A change that names no month goes ahead as before.
function monthGuard(req, res, next) {
  const expected = (req.body || {}).month;
  if (expected === undefined || expected === null) return next();
  const now = currentMonthKey();
  if (expected === now) return next();
  return res.status(409).json({ error: 'month_changed', month: now, monthName: currentMonthName() });
}

async function getBudgetsWithSpent(timeZone = homeTimeZone(), monthsBack = 0) {
  const { rows } = await pool.query(
    `${MONTH_CTE},
     -- This month: the budgets as they are now. Last month: its own copy.
     plan AS (
       SELECT id, category, budget, is_system, icon, sort_order
       FROM budgets
       WHERE $2::int = 0
       UNION ALL
       SELECT f.budget_id, f.category, f.budget, f.is_system, f.icon, f.sort_order
       FROM month m CROSS JOIN LATERAL budgets_for_month(m.start_date) f
       WHERE $2::int <> 0
     )
     SELECT b.id, b.category, b.budget, b.is_system, b.icon,
            -- Removed since that month: shown there, but nothing can be moved to it.
            NOT EXISTS (SELECT 1 FROM budgets now_ WHERE now_.id = b.id) AS gone,
            -- A savings line is negative, so adding it takes off what savings covered.
            COALESCE(SUM(c.amount_cents + COALESCE(l.amount_cents, 0)), 0)::int AS spent_cents
     FROM plan b
     CROSS JOIN month m
     LEFT JOIN charges c
       -- A category added since then is not in a past month: its charges there
       -- count in Other, so the month's total never changes.
       ON (c.then_category_id = b.id
           OR (b.is_system AND c.then_category_id IS NOT NULL AND c.then_category_id NOT IN (SELECT id FROM plan)))
      AND c.counted_on >= m.start_date
      AND c.counted_on <  m.end_date
     LEFT JOIN savings_lines l
       ON l.transaction_id = c.id
      AND l.kind = 'charge'
     GROUP BY b.id, b.category, b.budget, b.is_system, b.icon, b.sort_order
     ORDER BY b.is_system, b.sort_order, b.id`,
    [timeZone, monthsBack]
  );

  // spent: whole dollars, the shape the app already expects.
  // spent_cents: exact amount, for screens that want precision later.
  return rows.map((r) => ({ ...r, spent: Math.round(r.spent_cents / 100) }));
}

// What each category's spending came to over the past three whole months, as a
// monthly average in whole dollars: { total, byId }. For Plan the month, when
// more is planned than is usually spent. Counted as everywhere else.
// null when the charges do not reach back far enough to say.
async function getThreeMonthAverage(timeZone = homeTimeZone()) {
  const { rows } = await pool.query(
    `WITH span AS (
       SELECT (date_trunc('month', now() AT TIME ZONE $1::text) - interval '3 months')::date AS start_date,
              date_trunc('month', now() AT TIME ZONE $1::text)::date AS end_date
     ),
     charges AS (
       SELECT * FROM transactions_dated WHERE excluded = false AND removed_at IS NULL
     )
     SELECT c.category_id AS id,
            SUM(c.amount_cents + COALESCE(l.amount_cents, 0))::int AS cents,
            -- Known since the first week of the first month, or it is not three whole months.
            (SELECT MIN(counted_on) FROM charges) < (SELECT start_date + 7 FROM span) AS enough
     FROM charges c
     CROSS JOIN span s
     JOIN budgets b ON b.id = c.category_id
     LEFT JOIN savings_lines l ON l.transaction_id = c.id AND l.kind = 'charge'
     WHERE c.counted_on >= s.start_date AND c.counted_on < s.end_date
     GROUP BY c.category_id`,
    [timeZone]
  );
  if (rows.length === 0 || !rows[0].enough) return null;
  const monthly = (cents) => Math.max(0, Math.round(cents / 300));
  return {
    total: monthly(rows.reduce((sum, r) => sum + r.cents, 0)),
    byId: new Map(rows.map((r) => [r.id, monthly(r.cents)])),
  };
}

// A month's charges in one budget category, newest first.
// date is the day the charge happened, so it always matches the month shown.
async function getCategoryTransactions(budgetId, timeZone = homeTimeZone(), monthsBack = 0) {
  const { rows } = await pool.query(
    `${MONTH_CTE}
     SELECT t.id,
            to_char(t.happened_on, 'YYYY-MM-DD') AS date,
            COALESCE(t.merchant_name, t.raw_description, 'Unknown') AS merchant,
            t.amount_cents,
            t.pending,
            t.category_source,
            -- Who placed it here by hand. null when the rules did, or not known.
            (SELECT x.placed_by FROM transactions x WHERE x.id = t.id) AS placed_by,
            (SELECT p.name FROM transactions x JOIN users p ON p.id = x.placed_by WHERE x.id = t.id) AS placed_by_name,
            -- Is there a store to remember? Without one, "Always" has nothing to hold on to.
            (t.merchant_entity_id IS NOT NULL OR btrim(COALESCE(t.merchant_name, '')) <> '') AS has_store,
            t.provider_category AS kind,
            t.split_user_id,          -- null = Shared
            u.name AS split_name,     -- null = Shared
            a.name AS card_name,
            a.mask AS card_mask,
            -- A possible twin from a removed card (see sameCharge.js). null when none.
            (SELECT x.maybe_same_as FROM transactions x WHERE x.id = t.id) AS maybe_same_as,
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
     WHERE (t.then_category_id = $3
            -- As in getBudgetsWithSpent: Other holds what the month had no category for.
            OR ($2::int <> 0 AND t.then_category_id IS NOT NULL
                AND $3 IN (SELECT budget_id FROM budgets_for_month(m.start_date) WHERE is_system)
                AND t.then_category_id NOT IN (SELECT budget_id FROM budgets_for_month(m.start_date))))
       AND t.counted_on >= m.start_date
       AND t.counted_on <  m.end_date
     ORDER BY t.happened_on DESC, t.id DESC`,
    [timeZone, monthsBack, budgetId]
  );
  return withParts(rows, timeZone, monthsBack);
}

// Divided charges among rows (divide.js) also say what the whole came to, and
// every part, the charge's own category first:
//   whole_cents, parts: [{ id, budget_id, category, amount_cents,
//                         savings_cents, savings_target_name }]
async function withParts(rows, timeZone, monthsBack) {
  const { rows: parts } = await pool.query(
    `${MONTH_CTE},
     plan AS (
       SELECT id, category, is_system FROM budgets WHERE $2::int = 0
       UNION ALL
       SELECT f.budget_id, f.category, f.is_system
       FROM month m CROSS JOIN LATERAL budgets_for_month(m.start_date) f
       WHERE $2::int <> 0
     ),
     wholes AS (
       SELECT DISTINCT part_of_id AS id FROM transactions
       WHERE part_of_id IS NOT NULL AND (id = ANY($3::int[]) OR part_of_id = ANY($3::int[]))
     )
     SELECT w.id AS whole_id, t.id, t.amount_cents, b.id AS budget_id, b.category,
            COALESCE(-l.amount_cents, 0)::int AS savings_cents, st.name AS savings_target_name
     FROM wholes w
     JOIN transactions x ON x.id = w.id OR x.part_of_id = w.id
     JOIN charges t ON t.id = x.id
     LEFT JOIN savings_lines l ON l.transaction_id = t.id AND l.kind = 'charge'
     LEFT JOIN savings_targets st ON st.id = l.target_id
     LEFT JOIN LATERAL (
       -- Other holds what the month had no category for, as above.
       SELECT p.id, p.category FROM plan p WHERE p.id = t.then_category_id OR p.is_system
       ORDER BY (p.id = t.then_category_id) DESC LIMIT 1
     ) b ON true
     ORDER BY w.id, x.part_of_id NULLS FIRST, x.id`,
    [timeZone, monthsBack, rows.map((r) => r.id)]
  );
  if (parts.length === 0) return rows;
  const byWhole = new Map();
  const wholeOf = new Map();
  for (const { whole_id: whole, ...part } of parts) {
    if (!byWhole.has(whole)) byWhole.set(whole, []);
    byWhole.get(whole).push(part);
    wholeOf.set(part.id, whole);
  }
  return rows.map((r) => {
    if (!wholeOf.has(r.id)) return r;
    const all = byWhole.get(wholeOf.get(r.id));
    return { ...r, whole_cents: all.reduce((sum, p) => sum + p.amount_cents, 0), parts: all };
  });
}

// Which months home can show, with the names to display: this month, last
// month, and the earlier ones, newest first, thirteen in all. They start at the
// household's first month with budgets.
// closes: shown from the 1st to the 3rd, while last month is still closing.
async function getMonths(timeZone = homeTimeZone()) {
  const { rows } = await pool.query(
    `WITH m AS (
       SELECT date_trunc('month', now() AT TIME ZONE $1::text)::date AS this_start,
              (date_trunc('month', now() AT TIME ZONE $1::text) - interval '1 month')::date AS last_start,
              EXTRACT(DAY FROM now() AT TIME ZONE $1::text)::int AS today
     )
     SELECT to_char(this_start, 'FMMonth YYYY') AS this_label,
            to_char(last_start, 'FMMonth YYYY') AS last_label,
            to_char(last_start, 'YYYY-MM') AS last_key,
            to_char(this_start + 2, 'Mon FMDD') AS closes_label,
            today <= 3 AS closing,
            EXISTS (SELECT 1 FROM month_budgets WHERE month <= m.last_start) AS last_available,
            (SELECT json_agg(json_build_object(
                      'key', 'earlier', 'label', to_char(g, 'FMMonth YYYY'), 'month', to_char(g, 'YYYY-MM')) ORDER BY g DESC)
             FROM generate_series(
                    GREATEST((SELECT COALESCE(MIN(month), 'infinity') FROM month_budgets), (this_start - make_interval(months => $2::int - 1))::date)::timestamp,
                    (this_start - interval '2 months'), interval '1 month') g) AS earlier
     FROM m`,
    [timeZone, MONTHS_SHOWN]
  );
  const r = rows[0];
  return {
    current: { key: 'current', label: r.this_label, month: currentMonthKey(timeZone) },
    last: r.last_available
      ? { key: 'last', label: r.last_label, month: r.last_key, closes: r.closing ? r.closes_label : null }
      : null,
    earlier: r.earlier || [],
  };
}

// What one month adds to savings so far, in whole dollars.
// planned: planned savings, less any overspend (never below 0).
// bonus:   what remains of the month's budgets (never below 0).
async function monthSavings(timeZone, monthsBack) {
  const budgets = await getBudgetsWithSpent(timeZone, monthsBack);
  const budgetCents = budgets.reduce((sum, b) => sum + b.budget * 100, 0);
  const spentCents = budgets.reduce((sum, b) => sum + b.spent_cents, 0);
  const { rows } =
    monthsBack === 0
      ? await pool.query('SELECT planned_savings AS planned FROM household_settings WHERE id = 1')
      : await pool.query(
          `SELECT planned_savings_for_month(
             (date_trunc('month', now() AT TIME ZONE $1::text) - interval '1 month')::date) AS planned`,
          [timeZone]
        );
  const plannedCents = (rows[0] && rows[0].planned ? rows[0].planned : 0) * 100;
  const leftCents = budgetCents - spentCents;
  const planned = Math.round(Math.max(plannedCents + Math.min(leftCents, 0), 0) / 100);
  const bonus = Math.round(Math.max(leftCents, 0) / 100);
  return {
    planned,
    bonus,
    total: planned + bonus,
    over: leftCents < 0,
    plannedSet: Math.round(plannedCents / 100), // as set, before any overspend
  };
}

// The Savings card: this month so far, and last month while it is closing.
async function getSavingsMonths(timeZone = homeTimeZone()) {
  const { rows } = await pool.query(
    `SELECT to_char(date_trunc('month', now() AT TIME ZONE $1::text), 'FMMonth') AS this_name,
            to_char(date_trunc('month', now() AT TIME ZONE $1::text) - interval '1 month', 'FMMonth') AS last_name,
            to_char(date_trunc('month', now() AT TIME ZONE $1::text) + interval '2 days', 'FMMonth FMDD') AS closes_on`,
    [timeZone]
  );
  const names = rows[0];
  const months = await getMonths(timeZone);
  const current = { name: names.this_name, ...(await monthSavings(timeZone, 0)) };
  const closing =
    months.last && months.last.closes
      ? { name: names.last_name, closesOn: names.closes_on, ...(await monthSavings(timeZone, 1)) }
      : null;
  return { current, closing };
}

module.exports = {
  getSavingsMonths,
  getBudgetsWithSpent,
  getCategoryTransactions,
  getThreeMonthAverage,
  getMonths,
  monthsBackFrom,
  DEFAULT_TIME_ZONE,
  homeTimeZone,
  refreshHomeTimeZone,
  monthGuard,
};
