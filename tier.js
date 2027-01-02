// tier.js
// The sprinkles, and which praise Savings shows. Worked out from the closed
// months, oldest first, each time it is asked for.

const pool = require('./db');

// A closed month, and what it does to the sprinkles:
//   Up to 100% of the month's budgets: on track.
//   Over 100% up to 105%: on track if savings covered the overspend, a miss if not.
//   Over 105%: a miss.
//   Under 70%: holds. It neither adds a month nor takes one away.
//   The first month on track gives 2 sprinkles, then one more each month:
//   11 months is 12 sprinkles, and at 12 the circle becomes a cupcake.
//   A miss takes one month away (from 2 sprinkles it leaves none).
//   The cupcake is never lost. Every 12 further months on track add a topping;
//   a miss after that does not count, so the next topping comes a month later.
const YEAR = 12;
const PRAISES = 12;

function outcome(m) {
  if (m.budgetCents <= 0) return 'hold';
  const used = m.spentCents / m.budgetCents;
  if (used > 1.05 || (used > 1 && m.uncoveredCents > 0)) return 'miss';
  return used < 0.7 ? 'hold' : 'on';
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
  return { look: walkSprinkles(months), praise: praiseFor(months) };
}

module.exports = { walkSprinkles, praiseFor, getTier };
