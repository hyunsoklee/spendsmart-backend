// linking.js
// Links a bank and records the connection and its cards.
// Used by the link page, which is served only to the machine Sprinkles runs on,
// and by the app (startLink, finishLink), for a person's own card logins.

const pool = require('./db');
const adapter = require('./sync/plaidAdapter');
const { encryptToken, decryptToken } = require('./tokenCrypto');
const { syncConnection } = require('./sync/syncConnection');

// An error the page can show as a plain message, with a status code.
function pageError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

async function listPeople() {
  const { rows } = await pool.query('SELECT id, name FROM users WHERE left_at IS NULL ORDER BY id');
  return rows.map((u) => ({ id: u.id, name: u.name || `User ${u.id}` }));
}

// Everything the link page shows: people, linked banks, their cards.
async function getLinkStatus() {
  const people = await listPeople();
  const conns = await pool.query(
    `SELECT id, user_id, institution_id, institution_name, status, last_synced_at
     FROM connections ORDER BY id`
  );
  const cards = await pool.query(
    `SELECT id, connection_id, name, mask, default_split_user_id
     FROM accounts WHERE removed_at IS NULL ORDER BY id`
  );
  const charges = await pool.query(
    `SELECT a.connection_id, COUNT(*) AS count
     FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.removed_at IS NULL AND t.part_of_id IS NULL
     GROUP BY a.connection_id`
  );

  const chargeCount = new Map(charges.rows.map((r) => [r.connection_id, Number(r.count)]));

  return {
    environment: process.env.PLAID_ENV,
    people,
    connections: conns.rows.map((c) => ({
      id: c.id,
      userId: c.user_id,
      institutionId: c.institution_id,
      institutionName: c.institution_name,
      status: c.status,
      lastSyncedAt: c.last_synced_at,
      charges: chargeCount.get(c.id) || 0,
      cards: cards.rows
        .filter((a) => a.connection_id === c.id)
        .map((a) => ({
          id: a.id,
          name: a.name,
          mask: a.mask,
          defaultSplitUserId: a.default_split_user_id,
        })),
    })),
  };
}

async function requirePerson(userId) {
  const people = await listPeople();
  if (!people.some((p) => p.id === userId)) {
    throw pageError(400, 'Choose whose login this is.');
  }
}

async function createLinkToken(userId) {
  await requirePerson(userId);
  return adapter.createLinkToken(userId);
}

// Phase 1: save the new connection and its cards. No charges are fetched yet,
// so each card's default split can be chosen first.
async function startConnection({ userId, publicToken, institutionId, institutionName, allowDuplicate }) {
  await requirePerson(userId);
  if (typeof publicToken !== 'string' || publicToken === '') {
    throw pageError(400, 'The sign-in did not finish. Please try again.');
  }

  if (institutionId && !allowDuplicate) {
    const dup = await pool.query(
      `SELECT 1 FROM connections
       WHERE provider = $1 AND institution_id = $2 AND status <> 'disconnected'
       LIMIT 1`,
      [adapter.PROVIDER, institutionId]
    );
    if (dup.rows.length > 0) {
      throw pageError(409, 'This bank is already linked.', 'ALREADY_LINKED');
    }
  }

  const { accessToken, itemId } = await adapter.exchangePublicToken(publicToken);

  let connectionId;
  try {
    const { rows } = await pool.query(
      `INSERT INTO connections
         (user_id, provider, provider_item_id, institution_id, institution_name, access_token)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        userId,
        adapter.PROVIDER,
        itemId,
        institutionId || null,
        String(institutionName || 'Unknown bank').slice(0, 100),
        encryptToken(accessToken),
      ]
    );
    connectionId = rows[0].id;
  } catch (err) {
    // The item id is not a secret. It identifies the connection in Plaid's dashboard.
    throw pageError(
      500,
      `The bank was linked at Plaid (item ${itemId}) but could not be saved here: ${err.message}`
    );
  }

  const cards = await adapter.listCardAccounts(accessToken);
  for (const c of cards) {
    await pool.query(
      `INSERT INTO accounts (connection_id, provider_account_id, name, mask)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (connection_id, provider_account_id)
       DO UPDATE SET name = EXCLUDED.name, mask = EXCLUDED.mask`,
      [connectionId, c.providerAccountId, c.name, c.mask]
    );
  }

  return { connectionId, cards: cards.length };
}

// The split a card's new charges start with. null = Shared.
async function setCardDefaultSplit(accountId, splitUserId) {
  if (splitUserId !== null) await requirePerson(splitUserId);
  const res = await pool.query(
    'UPDATE accounts SET default_split_user_id = $1 WHERE id = $2',
    [splitUserId, accountId]
  );
  if (res.rowCount === 0) throw pageError(404, 'Card not found.');
}

// Phase 2, and any later refresh: fetch charges for one linked bank.
async function fetchCharges(connectionId) {
  const found = await pool.query('SELECT 1 FROM connections WHERE id = $1', [connectionId]);
  if (found.rows.length === 0) throw pageError(404, 'Linked bank not found.');
  return syncConnection(connectionId);
}

// ---------- From the app ----------

// The address of Plaid's own page, for one person's login.
async function startLink(userId) {
  const { token, url } = await adapter.createLinkToken(userId, { hosted: true });
  if (!url) throw pageError(502, 'Linking is not available right now');
  await pool.query(
    "UPDATE card_links SET status = 'closed', link_token = NULL WHERE started_at < now() - interval '7 hours' AND status <> 'done'"
  );
  await pool.query('INSERT INTO card_links (user_id, link_token) VALUES ($1, $2)', [userId, encryptToken(token)]);
  return { url };
}

// Back in the app: saves what was linked. Returns
//   { state: 'none' }       nothing was started, or it was left without linking
//   { state: 'open' }       Plaid's page has not been finished yet
//   { state: 'done', bank, cards, already }
//     cards    the new cards, still without charges, so each one's new
//              charges can be given to a person first
//     already  cards somebody has linked before; these are left out, so no
//              charge counts twice
async function finishLink(userId) {
  const { rows } = await pool.query(
    `SELECT id, link_token FROM card_links
     WHERE user_id = $1 AND status = 'open' AND started_at > now() - interval '7 hours' ORDER BY id DESC`,
    [userId]
  );
  let open = false;
  for (const link of rows) {
    const { logins, ended } = await adapter.readLink(decryptToken(link.link_token));
    if (logins.length === 0) {
      if (ended) await pool.query("UPDATE card_links SET status = 'closed', link_token = NULL WHERE id = $1", [link.id]);
      else open = true;
      continue;
    }
    // Only one caller saves it, however many ask at once.
    const { rowCount } = await pool.query(
      "UPDATE card_links SET status = 'saving' WHERE id = $1 AND status = 'open'", [link.id]);
    if (rowCount === 0) { open = true; continue; }
    try {
      const saved = [];
      for (const login of logins) saved.push(await saveLogin(userId, login));
      await pool.query("UPDATE card_links SET status = 'done', link_token = NULL WHERE id = $1", [link.id]);
      return {
        state: 'done',
        bank: saved.map((s) => s.bank).join(' and '),
        cards: saved.flatMap((s) => s.cards),
        already: saved.flatMap((s) => s.already),
      };
    } catch (err) {
      await pool.query(
        "UPDATE card_links SET status = $2 WHERE id = $1", [link.id, err.status === 409 ? 'closed' : 'open']);
      throw err;
    }
  }
  return { state: open ? 'open' : 'none' };
}

async function saveLogin(userId, { publicToken, institutionId, institutionName }) {
  const bank = institutionName || 'Your bank';
  // The same person's login at the same bank, again: nothing new to save.
  const { rows: same } = await pool.query(
    `SELECT 1 FROM connections WHERE provider = $1 AND institution_id = $2 AND user_id = $3 AND status <> 'disconnected' LIMIT 1`,
    [adapter.PROVIDER, institutionId, userId]
  );
  if (same.length) throw pageError(409, `You have already linked ${bank}`, 'ALREADY_LINKED');

  const { connectionId } = await startConnection({ userId, publicToken, institutionId, institutionName, allowDuplicate: true });
  // A card two people both see at the bank: whoever linked it first keeps it.
  const { rows: twice } = await pool.query(
    `UPDATE accounts n SET removed_at = now(), charges_removed = true
     FROM accounts o JOIN connections c ON c.id = o.connection_id
     WHERE n.connection_id = $1 AND o.connection_id <> $1 AND o.removed_at IS NULL
       AND c.institution_id = $2 AND o.mask IS NOT NULL AND o.mask = n.mask
     RETURNING n.name, n.mask`,
    [connectionId, institutionId]
  );
  const { rows: cards } = await pool.query(
    'SELECT id, name, mask FROM accounts WHERE connection_id = $1 AND removed_at IS NULL ORDER BY id', [connectionId]);
  return { bank, connectionId, cards, already: twice };
}

// The charges of someone's newly linked cards. The bank takes a while to hand
// over the first ones, so this looks again a few times.
const LOOK_AGAIN = [0, 30, 120, 600, 1800]; // seconds
async function fetchNewCards(userId) {
  const { rows } = await pool.query(
    "SELECT id FROM connections WHERE user_id = $1 AND status = 'active' AND created_at > now() - interval '7 hours'", [userId]);
  for (const c of rows) {
    for (const s of LOOK_AGAIN) {
      setTimeout(() => {
        syncConnection(c.id).catch((err) => console.error('Fetching a new card failed:', err.message));
      }, s * 1000).unref();
    }
  }
  return { fetching: rows.length };
}

module.exports = {
  startLink,
  finishLink,
  fetchNewCards,
  getLinkStatus,
  createLinkToken,
  startConnection,
  setCardDefaultSplit,
  fetchCharges,
};