// plan.js
// The two plan numbers saved as a single value: a category's budget and
// planned savings. Moved here from index.js so that a change can also be
// test-run (dryRun), and applied later once the other approvers agree.

const pool = require('./db');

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
    const result = await pool.query('UPDATE budgets SET budget = $1 WHERE id = $2', [newBudget, id]);
    if (result.rowCount === 0) throw httpError(404, 'No such category');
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

module.exports = { setBudget, setPlannedSavings };
