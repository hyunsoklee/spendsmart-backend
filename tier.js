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

// The sprinkles of the new look, worked out from the same closed months.
//   The first month on track gives 2 sprinkles, then one more each month:
//   11 months is 12 sprinkles, and at 12 the circle becomes a cupcake.
//   A miss takes one month away (from 2 sprinkles it leaves none).
//   Under 80%: holds, as above.
//   The cupcake is never lost. Every 12 further months on track add a topping;
//   a miss after that does not count, so the next topping comes a month later.
const YEAR = 12;
const PRAISES = 12;

function outcome(m) {
  if (m.budgetCents <= 0) return 'hold';
  const used = m.spentCents / m.budgetCents;
  if (used > 1.05 || (used > 1 && m.uncoveredCents > 0)) return 'miss';
  return used < 0.8 ? 'hold' : 'on';
}

function walkSprinkles(months) {
  let steps = 0;
  let extra = 0;
  let landed = false;
  for (const m of months) {
    const how = outcome(m);
    landed = how === 'on';
    if (how === 'on') {
      if (steps < YEAR) steps += 1;
      else extra += 1;
    } else if (how === 'miss' && steps < YEAR) {
      steps = Math.max(steps - 1, 0);
    }
  }
  const last = months[months.length - 1];
  const cupcake = steps >= YEAR;
  return {
    sprinkles: cupcake ? 0 : steps === 0 ? 0 : steps + 1,
    cupcake,
    toppings: Math.floor(extra / YEAR),
    // The last closed month, whether it gave a sprinkle, and whether it was
    // the one that completed the first year.
    lastMonth: last ? last.month : null,
    landed,
    yearDone: landed && cupcake && extra === 0,
  };
}

// Which praise to show on Savings: the next one after every closed month that
// added to savings, none (null) after a month that did not.
function praiseFor(months) {
  const saved = months.filter((m) => m.savedCents > 0).length;
  const last = months[months.length - 1];
  return last && last.savedCents > 0 ? (saved - 1) % PRAISES : null;
}

// tier and monthsToNext are what the app before the new look reads. Keep them
// until both phones have the new one.
async function getTier() {
  const { rows } = await pool.query(
    `SELECT to_char(month, 'YYYY-MM') AS month, budget_cents, spent_cents, uncovered_cents, saved_cents
     FROM month_closes ORDER BY month_closes.month`
  );
  const months = rows.map((r) => ({
    month: r.month,
    budgetCents: r.budget_cents,
    spentCents: r.spent_cents,
    uncoveredCents: r.uncovered_cents,
    savedCents: r.saved_cents,
  }));
  return { ...walkTier(months), look: walkSprinkles(months), praise: praiseFor(months) };
}

module.exports = { walkTier, walkSprinkles, praiseFor, getTier, GAPS };
