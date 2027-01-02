// divide.js
// One charge counted in several categories, such as a Costco trip.
//
// The bank's charge keeps its category and counts what the other parts leave.
// Each other part is a row of its own (migration 028), so its category, person
// and savings work like any charge's. For that one charge only: no store rule
// is saved or changed. Needs no one's OK, like moving a charge.

const crypto = require('crypto');
const pool = require('./db');
const { homeTimeZone } = require('./spending');

const MOST_PARTS = 20;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// What the app sends: every part except the charge's own category.
// Returns Map(budgetId -> cents).
function readParts(parts) {
  if (!Array.isArray(parts) || parts.length > MOST_PARTS) throw httpError(400, 'parts must be a list');
  const wanted = new Map();
  for (const p of parts) {
    if (!p || !Number.isInteger(p.budgetId) || !Number.isInteger(p.cents) || p.cents <= 0) {
      throw httpError(400, 'Each part needs a category and an amount');
    }
    if (wanted.has(p.budgetId)) throw httpError(400, 'Each category once');
    wanted.set(p.budgetId, p.cents);
  }
  return wanted;
}

// id: the charge, or any part of it. parts: all the other parts as they should
// be from now on; an empty list makes it one charge again.
async function divideCharge(id, parts, { userId = null, timeZone = homeTimeZone() } = {}) {
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'That charge does not exist');
  const wanted = readParts(parts);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: found } = await client.query('SELECT COALESCE(part_of_id, id) AS id FROM transactions WHERE id = $1', [id]);
    if (!found.length) throw httpError(404, 'That charge does not exist');
    const wholeId = found[0].id;
    // Held until the end, parts included, so that two changes cannot cross.
    const { rows } = await client.query(
      `SELECT id, part_of_id, account_id, amount_cents, currency, date, authorized_date, merchant_name, raw_description,
              provider_category, provider_category_primary, merchant_entity_id, account_owner_raw, pending,
              pending_of_id, split_user_id, excluded, removed_at, created_at, category_id,
              COALESCE(kept_category_id, category_id) AS then_category_id
       FROM transactions WHERE id = $1 OR part_of_id = $1 ORDER BY part_of_id NULLS FIRST, id FOR UPDATE`,
      [wholeId]
    );
    const [whole, ...old] = rows;
    if (!whole || whole.removed_at || whole.excluded) throw httpError(404, 'That charge does not exist');
    if (whole.pending) throw httpError(409, 'A charge can be divided once it has posted');
    if (whole.amount_cents <= 0) throw httpError(409, 'Only a charge can be divided');

    const { rows: when } = await client.query(
      `SELECT counted_on >= (date_trunc('month', now() AT TIME ZONE $2::text) - interval '1 month')::date AS recent,
              to_char(counted_on, 'FMMonth') AS month_name,
              EXISTS (SELECT 1 FROM month_closes c WHERE c.month = date_trunc('month', counted_on)::date) AS closed
       FROM transactions_dated WHERE id = $1`,
      [wholeId, timeZone]
    );
    if (!when[0].recent) throw httpError(409, 'Only this month and last month can be changed');

    if (wanted.has(whole.then_category_id)) throw httpError(400, 'The charge is already in that category');
    // A part already there may be in a category that has been removed since.
    const added = [...wanted.keys()].filter((b) => !old.some((p) => p.then_category_id === b));
    const { rows: known } = await client.query('SELECT id FROM budgets WHERE id = ANY($1::int[])', [added]);
    if (known.length !== added.length) throw httpError(400, 'Unknown budget category');

    const rest = whole.amount_cents - [...wanted.values()].reduce((sum, c) => sum + c, 0);
    if (rest <= 0) throw httpError(400, 'The parts come to more than the charge');

    // A part that stays keeps its row, and so its person and its savings.
    const keep = new Map();
    for (const p of old) {
      if (wanted.has(p.then_category_id) && !keep.has(p.then_category_id)) keep.set(p.then_category_id, p.id);
    }
    const becomes = new Map([[whole.id, rest]]);
    for (const p of old) becomes.set(p.id, keep.get(p.then_category_id) === p.id ? wanted.get(p.then_category_id) : 0);

    // Savings used on a part that becomes less than they are: what no longer
    // fits goes back to its target. Needs no OK, since it only returns. A month
    // that has closed keeps its savings as they were.
    const { rows: lines } = await client.query(
      `SELECT l.id, l.transaction_id, -l.amount_cents AS cents, t.id AS target_id, t.name
       FROM savings_lines l JOIN savings_targets t ON t.id = l.target_id
       WHERE l.kind = 'charge' AND l.transaction_id = ANY($1::int[]) FOR UPDATE OF l`,
      [rows.map((r) => r.id)]
    );
    const returned = [];
    for (const l of lines) {
      const stays = Math.min(l.cents, becomes.get(l.transaction_id));
      if (stays === l.cents) continue;
      if (when[0].closed) throw httpError(409, `${when[0].month_name} is closed, so its savings cannot change`);
      if (stays > 0) await client.query('UPDATE savings_lines SET amount_cents = $2 WHERE id = $1', [l.id, -stays]);
      else await client.query('DELETE FROM savings_lines WHERE id = $1', [l.id]);
      returned.push({ targetId: l.target_id, name: l.name, cents: l.cents - stays });
    }

    await client.query('DELETE FROM transactions WHERE part_of_id = $1 AND NOT (id = ANY($2::int[]))', [wholeId, [...keep.values()]]);
    for (const [budgetId, cents] of wanted) {
      if (keep.has(budgetId)) {
        await client.query('UPDATE transactions SET amount_cents = $2, updated_at = now() WHERE id = $1 AND amount_cents <> $2', [keep.get(budgetId), cents]);
        continue;
      }
      // created_at is the charge's: it decides which month a late one counts in.
      await client.query(
        `INSERT INTO transactions
           (part_of_id, account_id, provider, provider_txn_id, amount_cents, currency, date, authorized_date, merchant_name,
            raw_description, provider_category, provider_category_primary, merchant_entity_id, account_owner_raw,
            pending, pending_of_id, split_user_id, created_at, category_id, category_source, placed_by)
         SELECT id, account_id, 'part', $2, $3, currency, date, authorized_date, merchant_name,
            raw_description, provider_category, provider_category_primary, merchant_entity_id, account_owner_raw,
            false, pending_of_id, split_user_id, created_at, $4, 'user', $5
         FROM transactions WHERE id = $1`,
        [wholeId, `${wholeId}-${crypto.randomUUID()}`, cents, budgetId, userId]
      );
    }
    // Chosen by hand now: neither the rules nor the bank's updates move the rest.
    if (wanted.size > 0) await client.query("UPDATE transactions SET category_source = 'user' WHERE id = $1", [wholeId]);

    await client.query('COMMIT');
    return { id: wholeId, parts: wanted.size + (wanted.size > 0 ? 1 : 0), returned };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { divideCharge };
