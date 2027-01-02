// savings.js
// Savings targets: a named goal, and a record of every change to it.
// The amount set aside is always the sum of the target's lines.
//
// Amounts are whole cents. A rehearsal (dryRun) does everything and then
// undoes it, so the answer is real but nothing is kept.

const pool = require('./db');

const NAME_MAX = 20;
const MAX_CENTS = 1000000000; // $10,000,000

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function cleanName(name) {
  return String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
}

function checkCents(value, what) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_CENTS) {
    throw httpError(400, `${what} must be between $0 and $10,000,000`);
  }
  return value;
}

function checkId(id) {
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'That target does not exist');
  return id;
}

async function inTransaction(dryRun, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return { ...result, dryRun: Boolean(dryRun) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    // Two people adding the same name at the same moment.
    if (err.code === '23505') throw httpError(409, 'That name is already in use');
    throw err;
  } finally {
    client.release();
  }
}

// Targets in use, each with what is set aside and the category it shows on.
async function readTargets(db, where = '', params = []) {
  const { rows } = await db.query(
    `SELECT t.id, t.name, t.goal_cents, t.budget_id, t.is_flex, t.monthly_cents,
            b.category, b.icon, t.icon AS own_icon,
            COALESCE(SUM(l.amount_cents), 0)::int AS saved_cents,
            -- how much it changed since last month ended (home time zone)
            COALESCE(SUM(l.amount_cents) FILTER (
              WHERE l.created_at >= (current_budget_month()::timestamp AT TIME ZONE household_time_zone())
            ), 0)::int AS month_change_cents
     FROM savings_targets t
     LEFT JOIN budgets b ON b.id = t.budget_id
     LEFT JOIN savings_lines l ON l.target_id = t.id
     WHERE t.removed_at IS NULL ${where}
     GROUP BY t.id, b.id
     ORDER BY t.is_flex, t.sort_order, t.id`, // Flex savings last
    params
  );
  return rows;
}

async function readTarget(db, id) {
  const rows = await readTargets(db, 'AND t.id = $1', [checkId(id)]);
  if (rows.length === 0) throw httpError(404, 'That target does not exist');
  return rows[0];
}

// Holds the target until the transaction ends, so two changes at the same
// moment cannot both read the same balance.
async function lockTarget(client, id) {
  const { rows } = await client.query(
    'SELECT id FROM savings_targets WHERE id = $1 AND removed_at IS NULL FOR UPDATE',
    [checkId(id)]
  );
  if (rows.length === 0) throw httpError(404, 'That target does not exist');
}

async function checkNameFree(client, name, exceptId = null) {
  if (!name) throw httpError(400, 'A target needs a name');
  if (name.length > NAME_MAX) throw httpError(400, `A name can be up to ${NAME_MAX} characters`);
  const { rows } = await client.query(
    `SELECT 1 FROM savings_targets
     WHERE LOWER(name) = LOWER($1) AND removed_at IS NULL AND id IS DISTINCT FROM $2`,
    [name, exceptId]
  );
  if (rows.length > 0) throw httpError(409, 'That name is already in use');
}

async function checkBudget(client, budgetId) {
  if (budgetId === null) return null;
  if (!Number.isInteger(budgetId)) throw httpError(400, 'That category does not exist');
  const { rows } = await client.query('SELECT 1 FROM budgets WHERE id = $1', [budgetId]);
  if (rows.length === 0) throw httpError(400, 'That category does not exist');
  return budgetId;
}

function addLine(client, targetId, amountCents, kind, userId) {
  return client.query(
    'INSERT INTO savings_lines (target_id, amount_cents, kind, user_id) VALUES ($1, $2, $3, $4)',
    [targetId, amountCents, kind, Number.isInteger(userId) ? userId : null]
  );
}

// Flex savings is fixed: no new name, goal, category or monthly amount, and no removal.
function notFlex(target, what) {
  if (target.is_flex) throw httpError(400, `Flex savings cannot ${what}`);
}

// Each month: an optional amount; null means none.
// A target's own icon: an icon's name, or null for the neutral goal icon.
function checkIcon(icon) {
  if (icon === null) return;
  if (typeof icon !== 'string' || !/^[a-z][a-z-]{0,29}$/.test(icon)) throw httpError(400, 'Unknown icon');
}

function checkMonthly(value) {
  if (value === null) return null;
  return checkCents(value, 'The amount each month');
}

async function listTargets() {
  return { targets: await readTargets(pool) };
}

async function createTarget({ name, goalCents, savedCents = 0, budgetId = null, monthlyCents = null, icon = null, userId = null, dryRun = false } = {}) {
  const cleaned = cleanName(name);
  checkCents(goalCents, 'The amount aimed for');
  checkCents(savedCents, 'The amount set aside');
  checkMonthly(monthlyCents);
  checkIcon(icon);

  return inTransaction(dryRun, async (client) => {
    await checkNameFree(client, cleaned);
    await checkBudget(client, budgetId);

    const { rows } = await client.query(
      'INSERT INTO savings_targets (name, goal_cents, budget_id, monthly_cents, icon) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [cleaned, goalCents, budgetId, monthlyCents, icon]
    );
    const id = rows[0].id;

    // What was already set aside is the first line of the record.
    if (savedCents > 0) await addLine(client, id, savedCents, 'hand', userId);

    return readTarget(client, id);
  });
}

// Changes only what is sent. budgetId: null takes the target off its category;
// it then keeps that category's icon as its own, unless an icon is sent.
async function updateTarget(id, { name, goalCents, budgetId, monthlyCents, icon, dryRun = false } = {}) {
  return inTransaction(dryRun, async (client) => {
    await lockTarget(client, id);
    const before = await readTarget(client, id);
    notFlex(before, 'be edited');

    if (name !== undefined) {
      const cleaned = cleanName(name);
      await checkNameFree(client, cleaned, id);
      await client.query('UPDATE savings_targets SET name = $1 WHERE id = $2', [cleaned, id]);
    }
    if (goalCents !== undefined) {
      checkCents(goalCents, 'The amount aimed for');
      await client.query('UPDATE savings_targets SET goal_cents = $1 WHERE id = $2', [goalCents, id]);
    }
    if (budgetId !== undefined) {
      await checkBudget(client, budgetId);
      await client.query('UPDATE savings_targets SET budget_id = $1 WHERE id = $2', [budgetId, id]);
      if (budgetId === null && before.budget_id !== null && icon === undefined && !before.own_icon && before.icon) {
        await client.query('UPDATE savings_targets SET icon = $1 WHERE id = $2', [before.icon, id]);
      }
    }
    if (icon !== undefined) {
      checkIcon(icon);
      await client.query('UPDATE savings_targets SET icon = $1 WHERE id = $2', [icon, id]);
    }
    if (monthlyCents !== undefined) {
      checkMonthly(monthlyCents);
      await client.query('UPDATE savings_targets SET monthly_cents = $1 WHERE id = $2', [monthlyCents, id]);
    }

    return readTarget(client, id);
  });
}

// "Change amount set aside": the new total is given, and the difference
// becomes a line in the record.
async function setAmount(id, { savedCents, userId = null, dryRun = false } = {}) {
  checkCents(savedCents, 'The amount set aside');

  return inTransaction(dryRun, async (client) => {
    await lockTarget(client, id);
    const before = await readTarget(client, id);
    const changedBy = savedCents - before.saved_cents;

    if (changedBy !== 0) await addLine(client, id, changedBy, 'hand', userId);

    return { ...(await readTarget(client, id)), changedBy };
  });
}

// What is set aside goes to another target (moveToId), or leaves savings.
async function removeTarget(id, { moveToId = null, userId = null, dryRun = false } = {}) {
  return inTransaction(dryRun, async (client) => {
    await lockTarget(client, id);
    const target = await readTarget(client, id);
    notFlex(target, 'be removed');
    let movedTo = null;

    if (target.saved_cents > 0) {
      if (moveToId !== null) {
        if (moveToId === id) throw httpError(400, 'Choose a different target');
        await lockTarget(client, moveToId);
        const other = await readTarget(client, moveToId);
        await addLine(client, id, -target.saved_cents, 'move', userId);
        await addLine(client, moveToId, target.saved_cents, 'move', userId);
        movedTo = { id: other.id, name: other.name };
      } else {
        await addLine(client, id, -target.saved_cents, 'hand', userId);
      }
    }

    await client.query('UPDATE savings_targets SET removed_at = now() WHERE id = $1', [id]);

    return { id: target.id, name: target.name, saved_cents: target.saved_cents, movedTo };
  });
}

// "Move savings": from Flex or a target to another. Total saved does not change.
async function moveSavings({ fromId, toId, amountCents, userId = null, dryRun = false } = {}) {
  checkId(fromId);
  checkId(toId);
  if (fromId === toId) throw httpError(400, 'Choose a different place to move to');
  checkCents(amountCents, 'The amount');
  if (amountCents === 0) throw httpError(400, 'Enter an amount to move');

  return inTransaction(dryRun, async (client) => {
    // Locked in the same order every time, so two moves cannot wait on each other.
    for (const id of [fromId, toId].sort((a, b) => a - b)) await lockTarget(client, id);
    const from = await readTarget(client, fromId);
    if (amountCents > from.saved_cents) {
      throw httpError(400, `That is more than ${from.name} savings holds`);
    }
    await addLine(client, fromId, -amountCents, 'move', userId);
    await addLine(client, toId, amountCents, 'move', userId);
    return { from: await readTarget(client, fromId), to: await readTarget(client, toId) };
  });
}

// "Use savings": part or all of a posted charge is covered by one target.
// targetId null, or amountCents 0, takes the savings off the charge again.
async function useForCharge(transactionId, { targetId = null, amountCents = 0, userId = null, dryRun = false } = {}) {
  if (!Number.isInteger(transactionId) || transactionId <= 0) {
    throw httpError(404, 'That charge does not exist');
  }
  if (targetId !== null) checkId(targetId);
  if (!Number.isInteger(amountCents) || amountCents < 0) {
    throw httpError(400, 'The amount must be $0 or more');
  }

  return inTransaction(dryRun, async (client) => {
    // Holds the charge, so two changes to it cannot cross.
    const { rows: txns } = await client.query(
      // A divided charge: only what its other parts leave (divide.js).
      `SELECT t.id, (t.amount_cents - COALESCE((SELECT SUM(x.amount_cents) FROM transactions x WHERE x.part_of_id = t.id), 0))::int AS amount_cents,
              t.pending, t.excluded, t.removed_at
       FROM transactions t WHERE t.id = $1 FOR UPDATE`,
      [transactionId]
    );
    const txn = txns[0];
    if (!txn || txn.removed_at || txn.excluded) throw httpError(404, 'That charge does not exist');

    const { rows: oldRows } = await client.query(
      "SELECT id, target_id, amount_cents FROM savings_lines WHERE transaction_id = $1 AND kind = 'charge'",
      [transactionId]
    );
    const old = oldRows[0] || null;

    // Taking the savings off.
    if (targetId === null || amountCents === 0) {
      if (old) await client.query('DELETE FROM savings_lines WHERE id = $1', [old.id]);
      return { transactionId, targetId: null, amountCents: 0 };
    }

    if (txn.pending) throw httpError(400, 'Savings can be used once the charge has posted');
    if (txn.amount_cents <= 0) throw httpError(400, 'Savings can only be used for a charge');
    if (amountCents > txn.amount_cents) throw httpError(400, 'That is more than the charge');

    await lockTarget(client, targetId);
    const target = await readTarget(client, targetId);
    // What this charge already took from the same target is available again.
    const alreadyHere = old && old.target_id === targetId ? -old.amount_cents : 0;
    if (amountCents > target.saved_cents + alreadyHere) {
      throw httpError(400, `That is more than ${target.name} savings holds`);
    }

    if (old) await client.query('DELETE FROM savings_lines WHERE id = $1', [old.id]);
    await client.query(
      `INSERT INTO savings_lines (target_id, amount_cents, kind, user_id, transaction_id)
       VALUES ($1, $2, 'charge', $3, $4)`,
      [targetId, -amountCents, Number.isInteger(userId) ? userId : null, transactionId]
    );

    return { transactionId, targetId, amountCents, target: await readTarget(client, targetId) };
  });
}

// "Used for": the charges a target covered, newest first.
async function listUses(targetId) {
  const { rows } = await pool.query(
    `SELECT l.id, l.transaction_id,
            -l.amount_cents AS used_cents,
            to_char(COALESCE(t.date, l.created_at::date), 'YYYY-MM-DD') AS date,
            CASE WHEN t.id IS NULL THEN 'A removed charge'
                 ELSE COALESCE(t.merchant_name, t.raw_description, 'Unknown') END AS merchant
     FROM savings_lines l
     LEFT JOIN transactions t ON t.id = l.transaction_id
     WHERE l.target_id = $1 AND l.kind = 'charge'
     ORDER BY COALESCE(t.date, l.created_at::date) DESC, l.id DESC`,
    [checkId(targetId)]
  );
  return { uses: rows };
}

// Everything that changed a target's savings, newest first, each with what
// to call it: a month's savings (or covering a month's overspending), a move
// to or from another target, a charge it paid for, or an amount set by hand.
// Dates are the home time zone's; a charge's is the charge's own date.
async function listActivity(targetId) {
  const id = checkId(targetId);
  await readTarget(pool, id); // 404 if it does not exist
  const { rows } = await pool.query(
    `SELECT l.id, l.kind, l.amount_cents::int AS cents,
            to_char(l.month, 'FMMonth') AS month_name,
            to_char(COALESCE(t.date, (l.created_at AT TIME ZONE household_time_zone())::date), 'YYYY-MM-DD') AS date,
            CASE WHEN l.kind = 'charge' AND t.id IS NULL THEN 'A removed charge'
                 WHEN l.kind = 'charge' THEN COALESCE(t.merchant_name, t.raw_description, 'Unknown') END AS merchant,
            b.category AS charge_category,
            other.name AS other_name
     FROM savings_lines l
     LEFT JOIN transactions t ON t.id = l.transaction_id
     LEFT JOIN budgets b ON b.id = t.category_id
     -- a move is two lines written together: the other half names the other place
     LEFT JOIN LATERAL (
       SELECT o.name FROM savings_lines m JOIN savings_targets o ON o.id = m.target_id
       WHERE l.kind = 'move' AND m.kind = 'move' AND m.created_at = l.created_at
         AND m.target_id <> l.target_id AND m.amount_cents = -l.amount_cents
       ORDER BY abs(m.id - l.id) LIMIT 1
     ) other ON true
     WHERE l.target_id = $1 AND l.amount_cents <> 0
     ORDER BY l.created_at DESC, l.id DESC
     LIMIT 200`,
    [id]
  );
  const label = (r) => {
    if (r.kind === 'month') return r.cents > 0 ? `${r.month_name}'s savings` : `Covered ${r.month_name}'s overspending`;
    if (r.kind === 'move') {
      const place = r.other_name || 'another target';
      return r.cents > 0 ? `Moved from ${place}` : `Moved to ${place}`;
    }
    if (r.kind === 'charge') return r.cents < 0 ? `Used for ${r.merchant}` : `Back from ${r.merchant}`;
    return r.cents > 0 ? 'Set aside by hand' : 'Taken out by hand';
  };
  return {
    activity: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      cents: r.cents,
      date: r.date,
      label: label(r),
      category: r.kind === 'charge' ? r.charge_category : null,
    })),
  };
}

module.exports = {
  listTargets, createTarget, updateTarget, setAmount, removeTarget,
  moveSavings, useForCharge, listUses, listActivity, NAME_MAX,
};