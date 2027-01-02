// sync/syncConnection.js
// Pulls changes for one connection and files them into our tables.
// Everything in step 3-5 runs in one DB transaction: all or nothing.

const pool = require('../db');
const { loadRules, categorize } = require('./categorize');
const { decryptToken } = require('../tokenCrypto');
const { checkRelinked } = require('./relink');
const { countRefunds } = require('../refunds');

// One adapter per provider. Teller or SimpleFIN would be added here.
const adapters = {
  plaid: require('./plaidAdapter'),
};

// Fetches one connection, and keeps track of whether its bank asks for a new
// sign-in. The bank can also be fine again by itself, so every fetch looks.
async function syncConnection(connectionId) {
  try {
    return await fetchConnection(connectionId);
  } catch (err) {
    if (Object.values(adapters).some((a) => a.needsSignIn(err))) await markLogin(connectionId, { signInNeeded: true });
    throw err;
  }
}

async function markLogin(connectionId, { signInNeeded, bankUpdatedAt = null }) {
  await pool.query(
    `UPDATE connections
     SET sign_in_asked_at = CASE WHEN $2 THEN now() END, bank_updated_at = COALESCE($3, bank_updated_at)
     WHERE id = $1`,
    [connectionId, signInNeeded, bankUpdatedAt]
  );
}

async function fetchConnection(connectionId) {
  const connRes = await pool.query('SELECT * FROM connections WHERE id = $1', [connectionId]);
  const conn = connRes.rows[0];
  if (!conn) throw new Error(`Connection ${connectionId} not found`);

  const adapter = adapters[conn.provider];
  if (!adapter) throw new Error(`No adapter for provider "${conn.provider}"`);

  // 1. Card accounts: insert new ones, refresh names on existing ones.
    // The token is stored encrypted. Decrypt it only for this sync.
  const accessToken = decryptToken(conn.access_token);
  // Asked first: Plaid can go on answering with what it already has. When this
  // question itself fails, the charges are still fetched.
  const state = await adapter.loginState(accessToken).catch(() => null);
  if (state) await markLogin(conn.id, state);
  const cards = await adapter.listCardAccounts(accessToken);
  const accountByProviderId = new Map();
  for (const c of cards) {
    const { rows } = await pool.query(
      `INSERT INTO accounts (connection_id, provider_account_id, name, mask)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (connection_id, provider_account_id)
       DO UPDATE SET name = EXCLUDED.name, mask = EXCLUDED.mask
       RETURNING id, provider_account_id, default_split_user_id, removed_at,
                 replaces_account_id, history_from`,
      [conn.id, c.providerAccountId, c.name, c.mask]
    );
    accountByProviderId.set(rows[0].provider_account_id, rows[0]);
  }

  // 2. Changes since the last sync, plus the current rules.
  const { added, modified, removed, nextCursor } = await adapter.fetchChanges(
    accessToken,
    conn.sync_cursor
  );
  const rules = await loadRules();

  const counts = { added: 0, modified: 0, removed: 0, skippedNonCard: 0, skippedRemoved: 0, skippedRelinked: 0 };
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 3. Insert or update each charge.
    for (const t of [...added, ...modified]) {
      const acct = accountByProviderId.get(t.providerAccountId);
      if (!acct) {
        counts.skippedNonCard += 1; // checking, savings, loans: not our business
        continue;
      }
      if (acct.removed_at) {
        counts.skippedRemoved += 1; // a removed card: its charges stay as they were
        continue;
      }

      let { categoryId, excluded } = categorize(t, rules);
      let categorySource = 'auto';
      let splitUserId = acct.default_split_user_id;
      let placedBy = null;
      let keptCategoryId = null;
      let pendingOfId = null;

      // Pending -> posted: inherit any edits made to the pending version.
      if (t.pendingOfProviderTxnId) {
        const prev = await client.query(
          `SELECT id, category_id, category_source, split_user_id, placed_by, kept_category_id
           FROM transactions WHERE provider = $1 AND provider_txn_id = $2`,
          [adapter.PROVIDER, t.pendingOfProviderTxnId]
        );
        if (prev.rows[0]) {
          pendingOfId = prev.rows[0].id;
          splitUserId = prev.rows[0].split_user_id;
          keptCategoryId = prev.rows[0].kept_category_id;
          if (prev.rows[0].category_source === 'user') {
            categoryId = prev.rows[0].category_id;
            categorySource = 'user';
            placedBy = prev.rows[0].placed_by;
            excluded = false;
          }
        }
      }

      // A card linked again in place of a removed one: skip what the old card already has.
      const relink = await checkRelinked(client, adapter.PROVIDER, acct, t);
      if (relink.skip) {
        counts.skippedRelinked += 1;
        continue;
      }

      const { rows } = await client.query(
        `INSERT INTO transactions
           (account_id, provider, provider_txn_id, amount_cents, currency, date,
            authorized_date, merchant_name, raw_description, provider_category,
            account_owner_raw, category_id, category_source, pending, pending_of_id,
            split_user_id, excluded, merchant_entity_id, provider_category_primary, placed_by,
            kept_category_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
         ON CONFLICT (provider, provider_txn_id) DO UPDATE SET
           amount_cents              = EXCLUDED.amount_cents,
           date                      = EXCLUDED.date,
           authorized_date           = EXCLUDED.authorized_date,
           merchant_name             = EXCLUDED.merchant_name,
           raw_description           = EXCLUDED.raw_description,
           provider_category         = EXCLUDED.provider_category,
           provider_category_primary = EXCLUDED.provider_category_primary,
           merchant_entity_id        = EXCLUDED.merchant_entity_id,
           account_owner_raw         = EXCLUDED.account_owner_raw,
           pending                   = EXCLUDED.pending,
           pending_of_id             = COALESCE(EXCLUDED.pending_of_id, transactions.pending_of_id),
           -- Rung 1: a hand-tagged row keeps its category.
           category_id               = CASE WHEN transactions.category_source = 'user'
                                            THEN transactions.category_id
                                            ELSE EXCLUDED.category_id END,
           excluded                  = CASE WHEN transactions.category_source = 'user'
                                            THEN transactions.excluded
                                            ELSE EXCLUDED.excluded END,
           updated_at                = now()
         RETURNING (xmax = 0) AS inserted`,
        [
          acct.id, adapter.PROVIDER, t.providerTxnId, t.amountCents, t.currency, t.date,
          t.authorizedDate, t.merchantName, t.rawDescription,
          t.categoryDetailed || t.categoryPrimary, t.accountOwnerRaw,
          categoryId, categorySource, t.pending, pendingOfId, splitUserId, excluded,
          t.merchantEntityId, t.categoryPrimary, placedBy, keptCategoryId,
        ]
      );
      // Same merchant, same removal day, different amount: marked for a look.
      if (relink.maybeSameAs) {
        await client.query(
          'UPDATE transactions SET maybe_same_as = $1 WHERE provider = $2 AND provider_txn_id = $3',
          [relink.maybeSameAs, adapter.PROVIDER, t.providerTxnId]
        );
      }
      if (rows[0].inserted) counts.added += 1;
      else counts.modified += 1;
    }

    // The bank changed a divided charge to no more than its other parts come to:
    // it is one charge again, unless savings were used on a part.
    await client.query(
      `DELETE FROM transactions p
       USING transactions t
       WHERE p.part_of_id = t.id AND t.account_id IN (SELECT id FROM accounts WHERE connection_id = $1)
         AND t.amount_cents <= (SELECT SUM(x.amount_cents) FROM transactions x WHERE x.part_of_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM savings_lines l JOIN transactions x ON x.id = l.transaction_id WHERE x.part_of_id = t.id)`,
      [conn.id]
    );

    // 4. Soft-delete removed charges (including pending ones that posted).
    for (const providerTxnId of removed) {
      const res = await client.query(
        `UPDATE transactions SET removed_at = now(), updated_at = now()
         WHERE provider = $1 AND provider_txn_id = $2 AND removed_at IS NULL
           AND account_id IN (SELECT id FROM accounts WHERE removed_at IS NULL)`,
        [adapter.PROVIDER, providerTxnId]
      );
      counts.removed += res.rowCount;
    }

    // Refunds the bank labels like a card payment: the certain ones count.
    counts.refunds = await countRefunds(client, conn.id, rules.otherId);

    // 5. Advance the cursor only once everything above succeeded.
    await client.query(
      `UPDATE connections SET sync_cursor = $1, last_synced_at = now(), status = 'active'
       WHERE id = $2`,
      [nextCursor, conn.id]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return counts;
}

module.exports = { syncConnection };