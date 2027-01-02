// splits.js
// Each person's share of a category's budget, and gifts between shares.
//
// A category may have a split: a share for each person (budget_shares), with
// Shared taking the rest of the budget. Shared is never stored. A person who
// has left no longer counts, so their share returns to Shared.
//
// Spent per person comes from each charge's tag (split_user_id): a charge
// tagged to someone in the household counts in their share, everything else
// in Shared.
//
// When a budget goes down by more than Shared holds, Shared goes to $0 and
// the rest comes off the personal shares in proportion to their size, in
// whole dollars, any odd dollar off the largest share (fitShares).
//
// A gift moves part of one person's share to another's for this month only
// (share_gifts). It needs no OK, and is limited to what is left of the
// giver's share.

const pool = require('./db');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const MAX_DOLLARS = 10000000;
const isDollars = (v) => Number.isInteger(v) && v >= 0 && v <= MAX_DOLLARS;

// Everyone in the household, in a steady order.
async function members(db) {
  const { rows } = await db.query('SELECT id, name FROM users WHERE left_at IS NULL ORDER BY id');
  return rows;
}

// A category's shares as planned now, for people still in the household.
// Returns null when the category has no split.
async function readShares(db, budgetId, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT s.user_id, s.amount, u.name
     FROM budget_shares s JOIN users u ON u.id = s.user_id
     WHERE s.budget_id = $1 AND u.left_at IS NULL
     ORDER BY s.user_id ${lock ? 'FOR UPDATE OF s' : ''}`,
    [budgetId]
  );
  const { rows: any } = await db.query('SELECT 1 FROM budget_shares WHERE budget_id = $1 LIMIT 1', [budgetId]);
  if (any.length === 0) return null;
  return rows.map((r) => ({ userId: r.user_id, name: r.name, amount: r.amount }));
}

// Takes `cut` dollars off the shares, in proportion to their size, in whole
// dollars; any odd dollar comes off the largest share. Pure, for checking.
function cutInProportion(shares, cut) {
  const total = shares.reduce((sum, s) => sum + s.amount, 0);
  if (cut <= 0 || total === 0) return shares.map((s) => ({ ...s }));
  if (cut >= total) return shares.map((s) => ({ ...s, amount: 0 }));
  const out = shares.map((s) => ({ ...s, amount: s.amount - Math.floor((cut * s.amount) / total) }));
  let left = cut - shares.reduce((sum, s) => sum + Math.floor((cut * s.amount) / total), 0);
  while (left > 0) {
    // the largest share still above $0; ties go to the first person
    let k = -1;
    for (let i = 0; i < out.length; i += 1) if (out[i].amount > 0 && (k === -1 || out[i].amount > out[k].amount)) k = i;
    out[k].amount -= 1;
    left -= 1;
  }
  return out;
}

// The same cut, in proportion to this month's amounts (each share plus or minus
// this month's gifts), so two people with the same amount this month lose the
// same. Falls back to the plain cut if a gift would leave a share below $0.
function cutThisMonth(shares, cut, net) {
  const plain = () => cutInProportion(shares, cut);
  if (shares.every((s) => !net[s.userId])) return plain();
  const month = shares.map((s) => ({ ...s, amount: s.amount + (net[s.userId] || 0) }));
  if (month.some((s) => s.amount < 0)) return plain();
  const after = cutInProportion(month, cut).map((s) => ({ ...s, amount: s.amount - (net[s.userId] || 0) }));
  return after.some((s) => s.amount < 0) ? plain() : after;
}

// What a split looks like before and after, for showing in a request.
function describe(before, after, budgetBefore, budgetAfter) {
  const sumB = before.reduce((s, x) => s + x.amount, 0);
  const sumA = after.reduce((s, x) => s + x.amount, 0);
  return {
    shared: { was: budgetBefore - sumB, now: budgetAfter - sumA },
    people: after.map((a) => {
      const b = before.find((x) => x.userId === a.userId);
      return { userId: a.userId, name: a.name, was: b ? b.amount : 0, now: a.amount };
    }),
  };
}

async function writeShares(db, budgetId, shares) {
  for (const s of shares) {
    await db.query(
      `INSERT INTO budget_shares (budget_id, user_id, amount) VALUES ($1, $2, $3)
       ON CONFLICT (budget_id, user_id) DO UPDATE SET amount = EXCLUDED.amount`,
      [budgetId, s.userId, s.amount]
    );
  }
}

// A category's budget is changing to newBudget: keeps its split fitting.
// Raising, or lowering within what Shared holds, leaves the shares as they
// are (Shared takes the difference). Lowering past Shared cuts the shares.
// explicit: { userId: amount } chosen by hand instead (the Split line).
// Returns null when the category has no split, otherwise what changed.
async function fitShares(db, budgetId, budgetBefore, newBudget, explicit) {
  const before = await readShares(db, budgetId, { lock: true });
  if (!before && !explicit) return null;
  const current = before || [];
  let after;
  if (explicit) {
    after = await checkExplicit(db, budgetId, explicit, newBudget);
  } else {
    const sum = current.reduce((s, x) => s + x.amount, 0);
    after = sum > newBudget ? cutThisMonth(current, sum - newBudget, await giftNet(db, budgetId)) : current.map((s) => ({ ...s }));
  }
  if (after.some((a, i) => !current[i] || a.amount !== current[i].amount || a.userId !== current[i].userId)) {
    await writeShares(db, budgetId, after);
  }
  return describe(current, after, budgetBefore, newBudget);
}

// Shares chosen by hand: every amount whole dollars, for people still in the
// household, together no more than the budget. People left out keep $0.
async function checkExplicit(db, budgetId, explicit, budget) {
  if (!explicit || typeof explicit !== 'object' || Array.isArray(explicit)) {
    throw httpError(400, 'shares must list each person and an amount');
  }
  const people = await members(db);
  const after = people.map((p) => {
    const v = explicit[p.id] === undefined ? explicit[String(p.id)] : explicit[p.id];
    if (v !== undefined && !isDollars(Number(v))) throw httpError(400, 'Each share must be whole dollars');
    return { userId: p.id, name: p.name, amount: v === undefined ? 0 : Number(v) };
  });
  for (const key of Object.keys(explicit)) {
    if (!people.some((p) => String(p.id) === String(key))) throw httpError(400, 'Choose people in the household');
  }
  const sum = after.reduce((s, x) => s + x.amount, 0);
  if (sum > budget) throw httpError(400, 'The shares add up to more than the budget');
  return after;
}

// Split this budget, Change split, or (remove) no split at all.
// shares: { userId: amount }. Needs an OK (requestKinds.js 'split').
async function setShares(budgetId, { shares, remove = false, dryRun = false } = {}) {
  if (!Number.isInteger(budgetId)) throw httpError(404, 'Category not found');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT category, budget FROM budgets WHERE id = $1 FOR UPDATE', [budgetId]);
    if (rows.length === 0) throw httpError(404, 'Category not found');
    const budget = Number(rows[0].budget);
    const before = (await readShares(client, budgetId, { lock: true })) || [];
    let result;
    if (remove) {
      await client.query('DELETE FROM budget_shares WHERE budget_id = $1', [budgetId]);
      result = { removed: true, ...describe(before, before.map((b) => ({ ...b, amount: 0 })), budget, budget) };
    } else {
      const after = await checkExplicit(client, budgetId, shares, budget);
      await writeShares(client, budgetId, after);
      result = { removed: false, ...describe(before, after, budget, budget) };
    }
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return { id: budgetId, category: rows[0].category, budget, ...result, dryRun: Boolean(dryRun) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// The month to read: this month (0), last month (1), or one before, at home.
async function monthStart(db, monthsBack) {
  const { rows } = await db.query(
    `SELECT to_char((current_budget_month() - make_interval(months => $1::int))::date, 'YYYY-MM-DD') AS m`,
    [monthsBack]
  );
  return rows[0].m;
}

// The Split card: Shared and each person, with their budget for the month
// (gifts included) and what they spent. split is false when the category has
// no split; the rows then still show who spent what.
async function getCategorySplit(budgetId, monthsBack = 0, db = pool) {
  if (!Number.isInteger(budgetId)) throw httpError(404, 'Category not found');
  const month = await monthStart(db, monthsBack);
  const { rows: b } = await db.query(
    monthsBack === 0
      ? 'SELECT budget FROM budgets WHERE id = $1'
      : 'SELECT budget FROM budgets_for_month($2::date) WHERE budget_id = $1',
    monthsBack === 0 ? [budgetId] : [budgetId, month]
  );
  if (b.length === 0) throw httpError(404, 'Category not found');
  const budget = Number(b[0].budget);
  const people = await members(db);
  const { rows: planned } = await db.query(
    monthsBack === 0
      ? 'SELECT user_id, amount FROM budget_shares WHERE budget_id = $1'
      : 'SELECT user_id, amount FROM shares_for_month($2::date) WHERE budget_id = $1',
    monthsBack === 0 ? [budgetId] : [budgetId, month]
  );
  const { rows: gifts } = await db.query(
    'SELECT from_user, to_user, amount FROM share_gifts WHERE budget_id = $1 AND month = $2::date',
    [budgetId, month]
  );
  const { rows: spent } = await db.query(
    `SELECT c.split_user_id,
            COALESCE(SUM(c.amount_cents + COALESCE(l.amount_cents, 0)), 0)::int AS cents
     FROM transactions_then c
     LEFT JOIN savings_lines l ON l.transaction_id = c.id AND l.kind = 'charge'
     WHERE (c.then_category_id = $1
            -- A past month's Other also holds what it had no category for (spending.js).
            OR ($3::int <> 0 AND c.then_category_id IS NOT NULL
                AND $1 IN (SELECT budget_id FROM budgets_for_month($2::date) WHERE is_system)
                AND c.then_category_id NOT IN (SELECT budget_id FROM budgets_for_month($2::date))))
       AND c.excluded = false AND c.removed_at IS NULL
       AND c.counted_on >= $2::date AND c.counted_on < ($2::date + interval '1 month')
     GROUP BY c.split_user_id`,
    [budgetId, month, monthsBack]
  );
  const ids = new Set(people.map((p) => p.id));
  const spentOf = (id) => spent.filter((s) => s.split_user_id === id).reduce((sum, s) => sum + s.cents, 0);
  const sharedSpent = spent.filter((s) => !ids.has(s.split_user_id)).reduce((sum, s) => sum + s.cents, 0);
  const split = planned.length > 0;
  const plannedOf = (id) => (planned.find((p) => p.user_id === id) || { amount: 0 }).amount;
  const plannedSum = people.reduce((sum, p) => sum + plannedOf(p.id), 0);
  const rows = [
    { userId: null, name: 'Shared', budget: split ? budget - plannedSum : budget, spentCents: sharedSpent },
    ...people.map((p) => {
      const given = gifts.filter((g) => g.from_user === p.id).reduce((s, g) => s + g.amount, 0);
      const received = gifts.filter((g) => g.to_user === p.id).reduce((s, g) => s + g.amount, 0);
      return {
        userId: p.id,
        name: p.name,
        planned: plannedOf(p.id),
        given,
        received,
        budget: split ? plannedOf(p.id) - given + received : 0,
        spentCents: spentOf(p.id),
      };
    }),
  ];
  return { budgetId, month, budget, split, rows };
}

// Gives part of one's own share to someone else, for this month only.
async function giveGift(budgetId, fromUser, { toUserId, amount, dryRun = false } = {}) {
  if (!Number.isInteger(budgetId)) throw httpError(404, 'Category not found');
  const to = Number(toUserId);
  if (!Number.isInteger(to) || to === fromUser) throw httpError(400, 'Choose who receives it');
  if (!Number.isInteger(amount) || amount <= 0) throw httpError(400, 'Enter an amount');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One gift at a time per category, so two cannot both spend the same room.
    await client.query('SELECT id FROM budgets WHERE id = $1 FOR UPDATE', [budgetId]);
    const split = await getCategorySplit(budgetId, 0, client);
    if (!split.split) throw httpError(400, 'This category has no split');
    const giver = split.rows.find((r) => r.userId === fromUser);
    const taker = split.rows.find((r) => r.userId === to);
    if (!giver) throw httpError(403, 'Only someone in the household can give');
    if (!taker) throw httpError(400, 'Choose someone in the household');
    const room = Math.floor((giver.budget * 100 - giver.spentCents) / 100);
    if (amount > room) throw httpError(400, `That is more than is left of your share (${room > 0 ? `$${room}` : '$0'})`);
    const { rows } = await client.query(
      `INSERT INTO share_gifts (month, budget_id, from_user, to_user, amount)
       VALUES (current_budget_month(), $1, $2, $3, $4) RETURNING id`,
      [budgetId, fromUser, to, amount]
    );
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return {
      id: rows[0].id,
      budgetId,
      toUserId: to,
      amount,
      giver: { was: giver.budget, now: giver.budget - amount },
      receiver: { was: taker.budget, now: taker.budget + amount },
      dryRun: Boolean(dryRun),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// This month's gifts in a category, per person: + received, - given.
async function giftNet(db, budgetId) {
  const { rows } = await db.query(
    'SELECT from_user, to_user, amount FROM share_gifts WHERE budget_id = $1 AND month = current_budget_month()',
    [budgetId]
  );
  const net = {};
  for (const g of rows) {
    net[g.from_user] = (net[g.from_user] || 0) - g.amount;
    net[g.to_user] = (net[g.to_user] || 0) + g.amount;
  }
  return net;
}

// One emoji, from the person who received the gift, once.
const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})/u;
async function react(giftId, userId, emoji) {
  if (!Number.isInteger(giftId) || giftId <= 0) throw httpError(404, 'That gift does not exist');
  const e = typeof emoji === 'string' ? emoji.trim() : '';
  const graphemes = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(e)];
  if (graphemes.length !== 1 || !EMOJI.test(e) || e.length > 16) throw httpError(400, 'Choose one emoji');
  const { rows } = await pool.query('SELECT to_user FROM share_gifts WHERE id = $1', [giftId]);
  if (rows.length === 0) throw httpError(404, 'That gift does not exist');
  if (rows[0].to_user !== userId) throw httpError(403, 'Only the person who received it can react');
  // Once: not after a reaction, nor after the card was closed without one.
  const { rowCount } = await pool.query(
    `UPDATE share_gifts SET reaction = $3, reacted_at = now(), to_seen_at = now()
     WHERE id = $1 AND to_user = $2 AND reaction IS NULL AND to_seen_at IS NULL`,
    [giftId, userId, e]
  );
  if (rowCount === 0) throw httpError(409, 'Already answered');
  return { id: giftId, reaction: e };
}

// Closing the card without a reaction (the person receiving it), or Got it on
// a reaction (the giver).
async function giftSeen(giftId, userId) {
  if (!Number.isInteger(giftId) || giftId <= 0) throw httpError(404, 'That gift does not exist');
  await pool.query(
    `UPDATE share_gifts SET
       to_seen_at = CASE WHEN to_user = $2 THEN COALESCE(to_seen_at, now()) ELSE to_seen_at END,
       from_seen_at = CASE WHEN from_user = $2 AND reaction IS NOT NULL THEN COALESCE(from_seen_at, now()) ELSE from_seen_at END
     WHERE id = $1`,
    [giftId, userId]
  );
  return { id: giftId, seen: true };
}

// What Home shows about gifts, for one person:
//   received   gifts to this person not yet answered or closed
//   reactions  reactions to this person's gifts not yet seen
async function listGifts(userId) {
  const { rows: received } = await pool.query(
    `SELECT g.id, g.amount, b.category, u.name AS from_name
     FROM share_gifts g JOIN budgets b ON b.id = g.budget_id JOIN users u ON u.id = g.from_user
     WHERE g.to_user = $1 AND g.to_seen_at IS NULL AND g.month = current_budget_month()
     ORDER BY g.id`,
    [userId]
  );
  const { rows: reactions } = await pool.query(
    `SELECT g.id, g.reaction, b.category, u.name AS to_name
     FROM share_gifts g JOIN budgets b ON b.id = g.budget_id JOIN users u ON u.id = g.to_user
     WHERE g.from_user = $1 AND g.reaction IS NOT NULL AND g.from_seen_at IS NULL
     ORDER BY g.id`,
    [userId]
  );
  return { received, reactions };
}

module.exports = {
  members, readShares, cutInProportion, cutThisMonth, fitShares, setShares,
  getCategorySplit, giveGift, giftNet, react, giftSeen, listGifts,
};
