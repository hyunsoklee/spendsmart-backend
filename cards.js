// cards.js
// The household's linked cards, and removing one.
//
// A removed card is marked, never deleted: its charges belong to it, and
// deleting the card would delete them all. Removing can keep the charges
// (the default) or delete them too. Savings used for a deleted charge stay
// used, unless the person chooses to return what was used in a month that is
// still open. When the last card under a card login is removed, Sprinkles asks
// Plaid to end its access to that login and forgets the login's key.
//
// A rehearsal (dryRun) does everything except Plaid, then undoes it.

const pool = require('./db');
const plaid = require('./plaidClient');
const { decryptToken } = require('./tokenCrypto');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function checkId(id) {
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'That card does not exist');
  return id;
}

// Savings used for this card's charges in months that have not closed yet.
const OPEN_MONTH_SAVINGS = `
  FROM savings_lines l
  JOIN transactions_dated t ON t.id = l.transaction_id
  WHERE l.kind = 'charge'
    AND t.account_id = $1
    AND t.removed_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM month_closes mc
      WHERE mc.month = date_trunc('month', t.counted_on)::date
    )`;

async function listCards() {
  const { rows } = await pool.query(
    `SELECT a.id, a.name, a.mask, a.created_at, a.default_split_user_id, c.institution_name, c.user_id, u.name AS owner_name,
            c.sign_in_asked_at IS NOT NULL AS sign_in_again, COALESCE(c.bank_updated_at, c.last_synced_at) AS updated_at
     FROM accounts a
     JOIN connections c ON c.id = a.connection_id
     JOIN users u ON u.id = c.user_id
     WHERE a.removed_at IS NULL
     ORDER BY a.id`
  );
  return {
    cards: rows.map((r) => ({
      id: r.id,
      name: r.name,
      mask: r.mask,
      bank: r.institution_name,
      ownerId: r.user_id,
      ownerName: r.owner_name,
      linkedAt: r.created_at,
      splitUserId: r.default_split_user_id,
      // The bank asks for a new sign-in; no charges since updatedAt.
      signInAgain: r.sign_in_again,
      updatedAt: r.updated_at,
    })),
  };
}

// What the remove sheet needs to know before asking.
async function removalPreview(userId, accountId) {
  checkId(accountId);
  const card = await findCard(pool, accountId);
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(-l.amount_cents), 0)::int AS cents,
            array_agg(DISTINCT date_trunc('month', t.counted_on)::date
                      ORDER BY date_trunc('month', t.counted_on)::date) AS months
     ${OPEN_MONTH_SAVINGS}`,
    [accountId]
  );
  const { rows: held } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM transactions WHERE account_id = $1 AND removed_at IS NULL AND part_of_id IS NULL',
    [accountId]
  );
  // The months those savings were used in, by name, for the sheet's note.
  const months = (rows[0].months || [])
    .filter(Boolean)
    .map((m) => new Date(m).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }));
  return {
    canRemove: card.user_id === userId,
    charges: held[0].n,
    savingsReturnableCents: rows[0].cents,
    savingsMonths: months,
  };
}

async function findCard(db, accountId, lock = false) {
  const { rows } = await db.query(
    `SELECT a.id, a.connection_id, c.user_id
     FROM accounts a JOIN connections c ON c.id = a.connection_id
     WHERE a.id = $1 AND a.removed_at IS NULL
     ${lock ? 'FOR UPDATE OF a' : ''}`,
    [accountId]
  );
  if (!rows.length) throw httpError(404, 'That card does not exist');
  return rows[0];
}

async function removeCard(userId, accountId, { keepCharges = true, returnSavings = false, dryRun = false } = {}) {
  checkId(accountId);
  const keep = keepCharges !== false;
  const client = await pool.connect();
  let connectionId;
  let result;
  try {
    await client.query('BEGIN');
    const card = await findCard(client, accountId, true);
    if (card.user_id !== userId) {
      throw httpError(403, 'Only the person whose card login linked this card can remove it');
    }
    connectionId = card.connection_id;

    let savingsReturnedCents = 0;
    let chargesRemoved = 0;
    if (!keep) {
      if (returnSavings === true) {
        const { rows } = await client.query(
          `DELETE FROM savings_lines WHERE id IN (SELECT l.id ${OPEN_MONTH_SAVINGS})
           RETURNING amount_cents`,
          [accountId]
        );
        savingsReturnedCents = rows.reduce((sum, r) => sum - r.amount_cents, 0);
      }
      const res = await client.query('DELETE FROM transactions WHERE account_id = $1', [accountId]);
      chargesRemoved = res.rowCount;
    }

    await client.query(
      `UPDATE accounts SET removed_at = now(), removed_by = $2, charges_removed = $3 WHERE id = $1`,
      [accountId, userId, !keep]
    );
    result = { removed: true, chargesRemoved, savingsReturnedCents };
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  if (!dryRun) await disconnectIfEmpty(connectionId);
  return { ...result, dryRun: Boolean(dryRun) };
}

// Someone is leaving the household: their cards stop updating. Their charges
// stay, or go too, those of cards they removed earlier included; savings used
// for a deleted charge stay used. Part of a larger change (db). Returns their
// card logins, whose access ends once that change is kept.
async function removePersonsCards(db, userId, { keepCharges = true } = {}) {
  const { rows } = await db.query('SELECT id, status FROM connections WHERE user_id = $1', [userId]);
  const all = rows.map((r) => r.id);
  await db.query(
    `UPDATE accounts SET removed_at = now(), removed_by = $2
     WHERE connection_id = ANY($1::int[]) AND removed_at IS NULL`,
    [all, userId]
  );
  if (!keepCharges) {
    await db.query(
      'DELETE FROM transactions WHERE account_id IN (SELECT id FROM accounts WHERE connection_id = ANY($1::int[]))', [all]);
    await db.query('UPDATE accounts SET charges_removed = true WHERE connection_id = ANY($1::int[])', [all]);
  }
  return rows.filter((r) => r.status !== 'disconnected').map((r) => r.id);
}

// How many charges came from the cards a person linked.
async function countPersonsCharges(db, userId) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM transactions t
     JOIN accounts a ON a.id = t.account_id
     JOIN connections c ON c.id = a.connection_id
     WHERE c.user_id = $1 AND t.removed_at IS NULL AND t.part_of_id IS NULL`,
    [userId]
  );
  return rows[0].n;
}

// Whose new charges a card's are: a person, or null for Shared. Its owner's choice.
async function setDefaultSplit(userId, accountId, splitUserId) {
  checkId(accountId);
  const card = await findCard(pool, accountId);
  if (card.user_id !== userId) throw httpError(403, 'Only the person who linked this card can change it');
  if (splitUserId !== null) {
    const { rows } = await pool.query('SELECT 1 FROM users WHERE id = $1 AND left_at IS NULL', [splitUserId]);
    if (!rows.length) throw httpError(400, 'Choose Shared or a person');
  }
  await pool.query('UPDATE accounts SET default_split_user_id = $2 WHERE id = $1', [accountId, splitUserId]);
  return { id: accountId, splitUserId };
}

// A card login with no cards left: end Sprinkles' access at Plaid, then
// forget its key. If Plaid cannot be reached, the next fetch tries again.
async function disconnectIfEmpty(connectionId) {
  const { rows } = await pool.query(
    `SELECT c.id, c.provider, c.access_token, c.institution_name
     FROM connections c
     WHERE c.id = $1 AND c.status <> 'disconnected'
       AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.connection_id = c.id AND a.removed_at IS NULL)`,
    [connectionId]
  );
  if (!rows.length) return { disconnected: false };
  const conn = rows[0];
  try {
    if (conn.provider === 'plaid' && conn.access_token) {
      await plaid.itemRemove({ access_token: decryptToken(conn.access_token) });
    }
  } catch (err) {
    // Never log a token: only Plaid's code and message.
    const plaidError = err.response && err.response.data;
    console.error(
      `Could not end access to ${conn.institution_name}:`,
      plaidError ? `${plaidError.error_code}: ${plaidError.error_message}` : err.message
    );
    return { disconnected: false };
  }
  await pool.query(
    `UPDATE connections
     SET status = 'disconnected', disconnected_at = now(), access_token = NULL, sync_cursor = NULL
     WHERE id = $1`,
    [conn.id]
  );
  return { disconnected: true };
}

// Card logins whose cards were all removed, whose access could not be ended before.
async function disconnectEmptyLogins() {
  const { rows } = await pool.query(
    `SELECT c.id FROM connections c
     WHERE c.status <> 'disconnected'
       AND EXISTS (SELECT 1 FROM accounts a WHERE a.connection_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.connection_id = c.id AND a.removed_at IS NULL)`
  );
  for (const r of rows) await disconnectIfEmpty(r.id);
}

module.exports = {
  listCards, removalPreview, removeCard, removePersonsCards, countPersonsCharges, setDefaultSplit, disconnectIfEmpty, disconnectEmptyLogins,
};
