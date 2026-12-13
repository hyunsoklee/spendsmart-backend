// sameCharge.js
// A charge that may be the same as one from a removed card (see sync/relink.js:
// same merchant, removal day, different amount). The household decides:
//   keep both  -> the mark goes away;
//   keep new   -> the removed card's charge is deleted. If savings were used on
//                 it, the savings use moves to the new charge, or goes back to
//                 its target if the new charge already has one.

const pool = require('./db');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const CHARGE = `
  SELECT t.id, t.amount_cents,
         to_char(COALESCE(t.authorized_date, t.date), 'YYYY-MM-DD') AS date,
         COALESCE(t.merchant_name, t.raw_description, 'Unknown') AS merchant,
         a.name AS card_name, a.mask AS card_mask, a.removed_at IS NOT NULL AS card_removed
  FROM transactions t JOIN accounts a ON a.id = t.account_id
  WHERE t.id = $1`;

function shape(r) {
  return {
    id: r.id,
    amountCents: r.amount_cents,
    date: r.date,
    merchant: r.merchant,
    card: r.card_mask ? `${r.card_name} ••${r.card_mask}` : r.card_name,
    cardRemoved: r.card_removed,
  };
}

async function getPair(chargeId) {
  const id = Number(chargeId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'That charge does not exist');
  const { rows: mark } = await pool.query('SELECT maybe_same_as FROM transactions WHERE id = $1', [id]);
  if (!mark.length) throw httpError(404, 'That charge does not exist');
  if (!mark[0].maybe_same_as) throw httpError(409, 'This is already settled');
  const { rows: now } = await pool.query(CHARGE, [id]);
  const { rows: before } = await pool.query(CHARGE, [mark[0].maybe_same_as]);
  if (!before.length) throw httpError(409, 'This is already settled');
  return { now: shape(now[0]), before: shape(before[0]) };
}

async function settle(chargeId, { keep } = {}) {
  const id = Number(chargeId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'That charge does not exist');
  if (keep !== 'both' && keep !== 'new') throw httpError(400, 'Choose Keep both or Keep only the new one');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT id, maybe_same_as FROM transactions WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (!rows.length) throw httpError(404, 'That charge does not exist');
    const oldId = rows[0].maybe_same_as;
    if (!oldId) throw httpError(409, 'This is already settled');

    let removedId = null;
    if (keep === 'new') {
      const { rows: lines } = await client.query(
        `SELECT id, transaction_id FROM savings_lines
         WHERE kind = 'charge' AND transaction_id IN ($1, $2) FOR UPDATE`,
        [id, oldId]
      );
      const oldLine = lines.find((l) => l.transaction_id === oldId);
      const newLine = lines.find((l) => l.transaction_id === id);
      if (oldLine && !newLine) {
        await client.query('UPDATE savings_lines SET transaction_id = $1 WHERE id = $2', [id, oldLine.id]);
      } else if (oldLine) {
        await client.query('DELETE FROM savings_lines WHERE id = $1', [oldLine.id]);
      }
      await client.query('DELETE FROM transactions WHERE id = $1', [oldId]);
      removedId = oldId;
    }
    await client.query('UPDATE transactions SET maybe_same_as = NULL WHERE id = $1', [id]);

    const { rows: saved } = await client.query(
      `SELECT COALESCE(-l.amount_cents, 0)::int AS savings_cents, l.target_id, st.name AS target_name
       FROM transactions t
       LEFT JOIN savings_lines l ON l.transaction_id = t.id AND l.kind = 'charge'
       LEFT JOIN savings_targets st ON st.id = l.target_id
       WHERE t.id = $1`,
      [id]
    );
    await client.query('COMMIT');
    return {
      chargeId: id,
      removedId,
      savingsCents: saved[0].savings_cents,
      savingsTargetId: saved[0].target_id,
      savingsTargetName: saved[0].target_name,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { getPair, settle };
