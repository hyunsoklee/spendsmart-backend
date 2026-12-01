// tier.js
// The tier: steps 0 to 6, reached after 1, 2, 3, 6, 9 and 12 months on track.
// Worked out from the closed months, oldest first, each time it is asked for.
//   Up to 100% of the month's budgets: on track.
//   Over 100% up to 105%: on track if savings covered the overspend, a miss if not.
//   Over 105%: a miss.
//   A miss drops one step, and any progress toward the next step is lost.
//   Under 80%: holds. No step up or down, and it does not count toward the next.
// After a drop, the climb back uses the same gaps as the first time.

const pool = require('./db');

const GAPS = [1, 1, 1, 3, 3, 3]; // months on track from step n to step n + 1
const TOP = GAPS.length;

function walkTier(months) {
  let tier = 0;
  let progress = 0;
  for (const m of months) {
    if (m.budgetCents <= 0) continue;
    const used = m.spentCents / m.budgetCents;
    const miss = used > 1.05 || (used > 1 && m.uncoveredCents > 0);
    if (miss) {
      tier = Math.max(tier - 1, 0);
      progress = 0;
    } else if (used < 0.8) {
      // holds
    } else if (tier < TOP) {
      progress += 1;
      if (progress >= GAPS[tier]) {
        tier += 1;
        progress = 0;
      }
    }
  }
  return { tier, monthsToNext: tier < TOP ? GAPS[tier] - progress : 0 };
}

async function getTier() {
  const { rows } = await pool.query(
    'SELECT budget_cents, spent_cents, uncovered_cents FROM month_closes ORDER BY month'
  );
  return walkTier(
    rows.map((r) => ({ budgetCents: r.budget_cents, spentCents: r.spent_cents, uncoveredCents: r.uncovered_cents }))
  );
}

module.exports = { walkTier, getTier, GAPS };
