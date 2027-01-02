// monthclose.js
// Closing a month. When the 3rd of the next month ends in the household's
// timezone, the month's savings are added: planned savings plus the
// spend-free bonus, shared between targets by their Each month amounts, the
// rest to Flex savings. An overspend beyond planned savings comes out of Flex
// savings, then targets. Every amount is a 'month' line on the place it went
// to or came from, marked with the month. A closed month is never reopened.
//
// Amounts are cents. Months are 'YYYY-MM-DD' strings (the 1st), never Dates.
// A rehearsal (dryRun) does everything and then undoes it.

const pool = require('./db');

const CLOSE_LOCK = 4207; // one close at a time, whoever asks

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function checkMonth(month) {
  if (!/^\d{4}-\d{2}-01$/.test(String(month))) throw httpError(400, 'That month does not exist');
  return month;
}

// ---------- The arithmetic, on its own so it can be checked ----------

// What a month adds to savings, and what it overspent beyond planned savings.
function monthResult({ budgetCents, spentCents, plannedCents }) {
  const left = budgetCents - spentCents; // negative when over
  const bonus = Math.max(left, 0);
  const plannedAfter = plannedCents + Math.min(left, 0); // planned savings, less any overspend
  return {
    savedCents: Math.max(plannedAfter, 0) + bonus,
    overCents: Math.max(-plannedAfter, 0),
  };
}

// Shares what a month saved between targets by their Each month amounts.
// targets: [{id, monthlyCents, roomCents}] in list order, roomCents being what
// is left to reach the goal. A target never gets more than its room.
function splitSavings(savedCents, targets) {
  const wants = targets
    .map((t) => ({ id: t.id, want: Math.min(t.monthlyCents || 0, Math.max(t.roomCents, 0)) }))
    .filter((t) => t.want > 0);
  const totalWant = wants.reduce((sum, t) => sum + t.want, 0);
  if (savedCents >= totalWant) {
    return { shares: wants.map((t) => ({ id: t.id, cents: t.want })), flexCents: savedCents - totalWant };
  }
  // Not enough for every amount: the same share of each (for example 75% of each).
  const shares = wants.map((t) => ({ id: t.id, cents: Math.floor((savedCents * t.want) / totalWant) }));
  let leftover = savedCents - shares.reduce((sum, s) => sum + s.cents, 0);
  for (let i = 0; leftover > 0; i = (i + 1) % shares.length, leftover -= 1) shares[i].cents += 1;
  return { shares, flexCents: 0 };
}

// Covers an overspend: Flex savings first, then targets. holders: targets
// (not Flex) holding money, [{id, savedCents}]. With one holder, or when the
// rest needs all the targets hold, there is nothing to choose: they are drawn
// on now. Otherwise the rest waits for the sheet to choose which targets.
function coverOverspend(overCents, flexCents, holders) {
  const fromFlex = Math.min(overCents, Math.max(flexCents, 0));
  const rest = overCents - fromFlex;
  const held = holders.reduce((sum, h) => sum + h.savedCents, 0);
  const fromTargets = Math.min(rest, held);
  const uncovered = rest - fromTargets;
  if (fromTargets === 0) return { fromFlex, draws: [], toChoose: 0, uncovered };
  if (holders.length === 1) {
    return { fromFlex, draws: [{ id: holders[0].id, cents: fromTargets }], toChoose: 0, uncovered };
  }
  if (fromTargets === held) {
    return { fromFlex, draws: holders.map((h) => ({ id: h.id, cents: h.savedCents })), toChoose: 0, uncovered };
  }
  return { fromFlex, draws: [], toChoose: fromTargets, uncovered };
}

// ---------- Reading ----------

// Months whose close time has passed and that have not closed, from
// counting_from up to last month. A month closes when the 3rd of the next
// month ends in the household's timezone.
async function dueMonths(db = pool) {
  const { rows } = await db.query(
    `SELECT to_char(m, 'YYYY-MM-DD') AS month
     FROM household_settings s
     CROSS JOIN LATERAL generate_series(
       s.counting_from::timestamp,
       date_trunc('month', now() AT TIME ZONE s.time_zone) - interval '1 month',
       interval '1 month') AS m
     WHERE s.id = 1
       AND now() AT TIME ZONE s.time_zone >= m + interval '1 month 3 days'
       AND NOT EXISTS (SELECT 1 FROM month_closes c WHERE c.month = m::date)
     ORDER BY m`
  );
  return rows.map((r) => r.month);
}

// A month's budgets (its own copy), spending and planned savings.
async function monthTotals(db, month) {
  const { rows } = await db.query(
    `WITH plan AS (SELECT budget_id, budget FROM budgets_for_month($1::date))
     SELECT (SELECT COALESCE(SUM(budget), 0) * 100 FROM plan)::int AS budget_cents,
            (SELECT COALESCE(SUM(c.amount_cents + COALESCE(l.amount_cents, 0)), 0)
               FROM transactions_then c
               LEFT JOIN savings_lines l ON l.transaction_id = c.id AND l.kind = 'charge'
              WHERE c.excluded = false
                AND c.removed_at IS NULL
                -- Also in a category made since: it counts in Other (spending.js).
                AND c.then_category_id IS NOT NULL
                AND c.counted_on >= $1::date
                AND c.counted_on < ($1::date + interval '1 month'))::int AS spent_cents,
            (COALESCE(planned_savings_for_month($1::date), 0) * 100)::int AS planned_cents`,
    [month]
  );
  const r = rows[0];
  return { budgetCents: r.budget_cents, spentCents: r.spent_cents, plannedCents: r.planned_cents };
}

// Every place savings can be: targets in list order, then Flex savings.
async function readPlaces(db) {
  const { rows } = await db.query(
    `SELECT t.id, t.name, t.is_flex, t.goal_cents, t.monthly_cents,
            COALESCE(SUM(l.amount_cents), 0)::int AS saved_cents
     FROM savings_targets t
     LEFT JOIN savings_lines l ON l.target_id = t.id
     WHERE t.removed_at IS NULL
     GROUP BY t.id
     ORDER BY t.is_flex, t.sort_order, t.id`
  );
  return rows;
}

function addLine(db, targetId, cents, month, userId = null) {
  return db.query(
    `INSERT INTO savings_lines (target_id, amount_cents, kind, month, user_id)
     VALUES ($1, $2, 'month', $3::date, $4)`,
    [targetId, cents, month, Number.isInteger(userId) ? userId : null]
  );
}

async function inTransaction(dryRun, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [CLOSE_LOCK]);
    const result = await work(client);
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- Closing ----------

async function closeMonth(month, { dryRun = false } = {}) {
  checkMonth(month);
  return inTransaction(dryRun, async (client) => {
    const { rows: done } = await client.query('SELECT 1 FROM month_closes WHERE month = $1::date', [month]);
    if (done.length > 0) return null;

    // Worked out before the month is marked closed, so every charge it held counts.
    const totals = await monthTotals(client, month);
    const { savedCents, overCents } = monthResult(totals);

    await client.query('SELECT id FROM savings_targets WHERE removed_at IS NULL FOR UPDATE');
    const places = await readPlaces(client);
    const flex = places.find((p) => p.is_flex);
    const targets = places.filter((p) => !p.is_flex);
    const byId = new Map(places.map((p) => [p.id, p]));

    const lines = [];
    const add = (place, cents) => {
      if (cents !== 0) lines.push({ place, cents });
    };

    const split = splitSavings(
      savedCents,
      targets.map((t) => ({ id: t.id, monthlyCents: t.monthly_cents, roomCents: t.goal_cents - t.saved_cents }))
    );
    for (const s of split.shares) add(byId.get(s.id), s.cents);
    add(flex, split.flexCents);

    const cover = coverOverspend(
      overCents,
      flex.saved_cents,
      targets.filter((t) => t.saved_cents > 0).map((t) => ({ id: t.id, savedCents: t.saved_cents }))
    );
    add(flex, -cover.fromFlex);
    for (const d of cover.draws) add(byId.get(d.id), -d.cents);

    await client.query(
      `INSERT INTO month_closes (month, budget_cents, spent_cents, planned_cents, saved_cents,
                                 over_cents, from_flex_cents, to_choose_cents, uncovered_cents)
       VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [month, totals.budgetCents, totals.spentCents, totals.plannedCents, savedCents,
       overCents, cover.fromFlex, cover.toChoose, cover.uncovered]
    );
    for (const l of lines) await addLine(client, l.place.id, l.cents, month);

    return {
      month,
      ...totals,
      savedCents,
      overCents,
      fromFlexCents: cover.fromFlex,
      toChooseCents: cover.toChoose,
      uncoveredCents: cover.uncovered,
      lines: lines.map((l) => ({ name: `${l.place.name} savings`, cents: l.cents })),
      dryRun: Boolean(dryRun),
    };
  });
}

// Closes every month that is due, oldest first. Only one run at a time.
let running = null;
function closeDueMonths() {
  if (running) return running;
  running = (async () => {
    const closed = [];
    for (const month of await dueMonths()) {
      const result = await closeMonth(month);
      if (result) {
        closed.push(result);
        console.log(`Closed the month of ${month}`);
      }
    }
    return closed;
  })().finally(() => {
    running = null;
  });
  return running;
}

// ---------- The month-end sheet ----------

// The sheet to show this person: the oldest closed month they have not seen,
// or any month still waiting for targets to be chosen. { sheet: null } if none.
async function getSheet(userId) {
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) throw httpError(400, 'Who is asking?');
  const { rows } = await pool.query(
    `SELECT to_char(c.month, 'YYYY-MM-DD') AS month, to_char(c.month, 'FMMonth') AS name,
            to_char(c.month + interval '1 month', 'FMMonth') AS next_name,
            c.budget_cents, c.spent_cents, c.planned_cents, c.saved_cents, c.over_cents,
            c.from_flex_cents, c.to_choose_cents, c.uncovered_cents,
            c.confirmed_at IS NOT NULL AS confirmed
     FROM month_closes c
     WHERE (c.to_choose_cents > 0
            -- not while the targets chosen wait for the other approvers' OK
            AND NOT EXISTS (SELECT 1 FROM change_requests r
                            WHERE r.status = 'waiting' AND r.kind = 'month_draws'
                              AND r.payload->>'month' = to_char(c.month, 'YYYY-MM-DD')))
        OR NOT EXISTS (SELECT 1 FROM month_close_seen s WHERE s.month = c.month AND s.user_id = $1)
     ORDER BY c.month
     LIMIT 1`,
    [uid]
  );
  if (rows.length === 0) return { sheet: null };
  const sheet = rows[0];
  const { rows: lines } = await pool.query(
    `SELECT t.id, t.name, t.is_flex, SUM(l.amount_cents)::int AS cents
     FROM savings_lines l
     JOIN savings_targets t ON t.id = l.target_id
     WHERE l.kind = 'month' AND l.month = $1::date
     GROUP BY t.id
     ORDER BY t.is_flex, t.sort_order, t.id`,
    [sheet.month]
  );
  const holders = (await readPlaces(pool))
    .filter((p) => !p.is_flex && p.saved_cents > 0)
    .map((p) => ({ id: p.id, name: p.name, saved_cents: p.saved_cents }));
  // "For December, consider changing": categories noticeably off their
  // budget in the closed month. Off by at least 10% and by at least 1% of the
  // month's budgets, rounded up to the next $10, so the floor fits each
  // household. Every one that qualifies, biggest gap first. Only categories
  // still in use, since tapping one opens its budget for the new month.
  const { rows: cats } = await pool.query(
    `WITH plan AS (SELECT budget_id, category, icon, budget, is_system FROM budgets_for_month($1::date))
     SELECT p.budget_id AS id, p.category, p.icon,
            (p.budget * 100)::int AS budget_cents,
            COALESCE(SUM(c.amount_cents + COALESCE(l.amount_cents, 0)), 0)::int AS spent_cents,
            (b.id IS NOT NULL) AS in_use
     FROM plan p
     LEFT JOIN budgets b ON b.id = p.budget_id
     LEFT JOIN transactions_then c
       ON (c.then_category_id = p.budget_id
           OR (p.is_system AND c.then_category_id IS NOT NULL AND c.then_category_id NOT IN (SELECT budget_id FROM plan)))
      AND c.excluded = false AND c.removed_at IS NULL
      AND c.counted_on >= $1::date AND c.counted_on < ($1::date + interval '1 month')
     LEFT JOIN savings_lines l ON l.transaction_id = c.id AND l.kind = 'charge'
     GROUP BY p.budget_id, p.category, p.icon, p.budget, b.id`,
    [sheet.month]
  );
  const totalBudget = cats.reduce((sum, c) => sum + c.budget_cents, 0);
  const floorCents = Math.ceil((totalBudget * 0.01) / 1000) * 1000;
  const categories = cats
    .filter((c) => c.in_use && c.budget_cents > 0)
    .filter((c) => {
      const gap = Math.abs(c.spent_cents - c.budget_cents);
      return gap >= 0.1 * c.budget_cents && gap >= floorCents;
    })
    .sort((a, b) => Math.abs(b.spent_cents - b.budget_cents) - Math.abs(a.spent_cents - a.budget_cents))
    .map(({ id, category, icon, budget_cents, spent_cents }) => ({ id, category, icon, budget_cents, spent_cents }));

  // Someone's choice of targets for the rest of an overspend, waiting for an OK.
  const { rows: waiting } = await pool.query(
    `SELECT r.id, r.detail, u.name AS asked_by_name,
            EXISTS (SELECT 1 FROM change_request_answers a
                    WHERE a.request_id = r.id AND a.user_id = $2 AND a.answer IS NULL) AS for_me
     FROM change_requests r
     JOIN users u ON u.id = r.asked_by
     WHERE r.status = 'waiting' AND r.kind = 'month_draws' AND r.payload->>'month' = $1
     ORDER BY r.id DESC
     LIMIT 1`,
    [sheet.month, uid]
  );

  return { sheet: { ...sheet, lines, holders, categories, waiting_draws: waiting[0] || null } };
}

// The rest of an overspend, from the targets chosen on the sheet.
// draws: [{targetId, amountCents}], adding up to exactly what is waiting.
async function chooseTargets(month, { draws, userId = null, dryRun = false } = {}) {
  checkMonth(month);
  if (!Array.isArray(draws) || draws.length === 0) throw httpError(400, 'Choose at least one target');
  return inTransaction(dryRun, async (client) => {
    const { rows } = await client.query(
      'SELECT to_choose_cents FROM month_closes WHERE month = $1::date FOR UPDATE',
      [month]
    );
    if (rows.length === 0) throw httpError(404, 'That month has not closed');
    const waiting = rows[0].to_choose_cents;
    if (waiting === 0) throw httpError(400, 'Nothing is waiting to be covered');

    await client.query('SELECT id FROM savings_targets WHERE removed_at IS NULL FOR UPDATE');
    const places = await readPlaces(client);
    const seen = new Set();
    let total = 0;
    for (const d of draws) {
      const place = places.find((p) => p.id === d.targetId && !p.is_flex);
      if (!place || seen.has(d.targetId)) throw httpError(400, 'Choose each target once');
      if (!Number.isInteger(d.amountCents) || d.amountCents <= 0) throw httpError(400, 'Each amount must be more than $0');
      if (d.amountCents > place.saved_cents) throw httpError(400, `That is more than ${place.name} savings holds`);
      seen.add(d.targetId);
      total += d.amountCents;
    }
    if (total !== waiting) throw httpError(400, 'The amounts must add up to what is left to cover');

    for (const d of draws) await addLine(client, d.targetId, -d.amountCents, month, userId);
    await client.query('UPDATE month_closes SET to_choose_cents = 0 WHERE month = $1::date', [month]);
    return { month, coveredCents: total, dryRun: Boolean(dryRun) };
  });
}

// Done on the sheet. Refused while targets are still to be chosen.
async function confirmClose(month, { userId = null } = {}) {
  checkMonth(month);
  const uid = Number(userId);
  return inTransaction(false, async (client) => {
    const { rows } = await client.query(
      'SELECT to_choose_cents FROM month_closes WHERE month = $1::date FOR UPDATE',
      [month]
    );
    if (rows.length === 0) throw httpError(404, 'That month has not closed');
    if (rows[0].to_choose_cents > 0) throw httpError(400, 'Choose which targets cover the rest first');
    await client.query(
      `UPDATE month_closes
       SET confirmed_at = COALESCE(confirmed_at, now()), confirmed_by = COALESCE(confirmed_by, $2)
       WHERE month = $1::date`,
      [month, Number.isInteger(uid) && uid > 0 ? uid : null]
    );
    if (Number.isInteger(uid) && uid > 0) {
      await client.query(
        'INSERT INTO month_close_seen (month, user_id) VALUES ($1::date, $2) ON CONFLICT DO NOTHING',
        [month, uid]
      );
    }
    return { month, confirmed: true };
  });
}

// The sheet was closed without Done: seen, and the suggested split stands.
async function markSeen(month, { userId } = {}) {
  checkMonth(month);
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) throw httpError(400, 'Who is asking?');
  await pool.query(
    'INSERT INTO month_close_seen (month, user_id) VALUES ($1::date, $2) ON CONFLICT DO NOTHING',
    [month, uid]
  );
  return { month, seen: true };
}

module.exports = {
  monthResult, splitSavings, coverOverspend,
  dueMonths, closeMonth, closeDueMonths,
  getSheet, chooseTargets, confirmClose, markSeen,
};
