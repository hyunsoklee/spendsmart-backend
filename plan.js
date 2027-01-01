// plan.js
// The two plan numbers saved as a single value: a category's budget and
// planned savings. Moved here from index.js so that a change can also be
// test-run (dryRun), and applied later once the other approvers agree.

const pool = require('./db');
const splits = require('./splits');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// A category's budget, in whole dollars. "was" is the budget before.
async function setBudget(id, newBudget, { dryRun = false } = {}) {
  if (!Number.isInteger(id) || !Number.isInteger(newBudget) || newBudget < 0) {
    throw httpError(400, 'id and newBudget are required');
  }
  const { rows } = await pool.query('SELECT category, budget FROM budgets WHERE id = $1', [id]);
  if (rows.length === 0) throw httpError(404, 'No such category');
  if (!dryRun) {
    // The budget and its split change together.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query('UPDATE budgets SET budget = $1 WHERE id = $2', [newBudget, id]);
      if (result.rowCount === 0) throw httpError(404, 'No such category');
      await splits.fitShares(client, id, Number(rows[0].budget), newBudget);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  return {
    success: true,
    id,
    newBudget,
    category: rows[0].category,
    was: Number(rows[0].budget),
    dryRun: Boolean(dryRun),
  };
}

// Planned savings, in whole dollars. Applies to this month on; past months
// keep theirs (month_plans).
async function setPlannedSavings(value, { dryRun = false } = {}) {
  if (!Number.isInteger(value) || value < 0 || value > 10000000) {
    throw httpError(400, 'Planned savings must be whole dollars, $0 or more');
  }
  const { rows } = await pool.query('SELECT planned_savings FROM household_settings WHERE id = 1');
  if (rows.length === 0) throw new Error('No household settings found.');
  if (!dryRun) {
    await pool.query(
      'UPDATE household_settings SET planned_savings = $1, updated_at = now() WHERE id = 1',
      [value]
    );
  }
  return { plannedSavings: value, was: Number(rows[0].planned_savings), dryRun: Boolean(dryRun) };
}

const MAX_DOLLARS = 10000000;
const isDollars = (v) => Number.isInteger(v) && v >= 0 && v <= MAX_DOLLARS;

// Several budgets and planned savings changed together, all or nothing: the
// Adjust pop-up (one category and where the money comes from or goes), spread
// over several items, and the month plan.
//
// Every change balances: what goes up is matched by what goes down, unless
// spend + save (all budgets plus planned savings) is raised or lowered on
// purpose, by exactly totalChange (whole dollars; 0 when it balances).
//
// input:
//   lines           [{ id, budget, was? }]  categories, in whole dollars
//   plannedSavings  { value, was? }         optional
//   totalChange     whole dollars, + raises spend + save, - lowers it
// "was" is what the person saw. If something has changed since (someone else
// saved a change), nothing is saved and the answer is 409.
async function setPlan(input, { dryRun = false } = {}) {
  const { lines = [], plannedSavings, totalChange = 0 } = input || {};
  if (!Array.isArray(lines) || lines.length > 60) throw httpError(400, 'lines must be a list');
  const seen = new Set();
  for (const l of lines) {
    if (!l || !Number.isInteger(l.id) || !isDollars(l.budget)) {
      throw httpError(400, 'Each line needs a category and a whole number of dollars');
    }
    if (l.was !== undefined && !isDollars(l.was)) throw httpError(400, 'was must be whole dollars');
    if (l.shares !== undefined && (l.shares === null || typeof l.shares !== 'object' || Array.isArray(l.shares))) {
      throw httpError(400, 'shares must list each person and an amount');
    }
    if (seen.has(l.id)) throw httpError(400, 'Each category once');
    seen.add(l.id);
  }
  if (plannedSavings !== undefined && plannedSavings !== null) {
    if (!isDollars(plannedSavings.value)) throw httpError(400, 'Planned savings must be whole dollars, $0 or more');
    if (plannedSavings.was !== undefined && !isDollars(plannedSavings.was)) throw httpError(400, 'was must be whole dollars');
  }
  if (!Number.isInteger(totalChange) || Math.abs(totalChange) > MAX_DOLLARS) {
    throw httpError(400, 'totalChange must be whole dollars');
  }
  if (lines.length === 0 && !plannedSavings) throw httpError(400, 'Nothing to change');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Held until the end, so two changes at the same moment cannot cross.
    const { rows: budgets } = await client.query(
      'SELECT id, category, budget FROM budgets ORDER BY id FOR UPDATE'
    );
    const { rows: settings } = await client.query(
      'SELECT planned_savings FROM household_settings WHERE id = 1 FOR UPDATE'
    );
    if (settings.length === 0) throw new Error('No household settings found.');
    const byId = new Map(budgets.map((b) => [b.id, b]));
    const psWas = Number(settings[0].planned_savings);
    const totalBefore = budgets.reduce((sum, b) => sum + Number(b.budget), 0) + psWas;

    let delta = 0;
    const out = [];
    for (const l of lines) {
      const b = byId.get(l.id);
      if (!b) throw httpError(404, 'Category not found');
      const was = Number(b.budget);
      if (l.was !== undefined && l.was !== was) throw httpError(409, 'Something changed in the meantime');
      delta += l.budget - was;
      out.push({ id: l.id, category: b.category, was, now: l.budget, shares: l.shares });
    }
    let ps = null;
    if (plannedSavings) {
      if (plannedSavings.was !== undefined && plannedSavings.was !== psWas) {
        throw httpError(409, 'Something changed in the meantime');
      }
      delta += plannedSavings.value - psWas;
      ps = { was: psWas, now: plannedSavings.value };
    }
    if (delta !== totalChange) throw httpError(400, 'The changes must balance');

    for (const l of out) {
      if (l.now !== l.was) await client.query('UPDATE budgets SET budget = $1 WHERE id = $2', [l.now, l.id]);
      // Its split follows: Shared first, then the shares in proportion, or
      // the shares chosen by hand (the Split line).
      l.split = await splits.fitShares(client, l.id, l.was, l.now, l.shares);
      delete l.shares;
    }
    if (ps && ps.now !== ps.was) {
      await client.query(
        'UPDATE household_settings SET planned_savings = $1, updated_at = now() WHERE id = 1',
        [ps.now]
      );
    }
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return {
      success: true,
      lines: out,
      plannedSavings: ps,
      totalBefore,
      totalAfter: totalBefore + delta,
      savingsAfter: ps ? ps.now : psWas,
      dryRun: Boolean(dryRun),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { setBudget, setPlannedSavings, setPlan };
