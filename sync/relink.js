// sync/relink.js
// A card linked again in place of a removed one. Plaid gives it new IDs, so
// its history would double the charges the old card kept. The rule:
//   - charges from before the removal day are skipped (the old card has them);
//   - on the removal day, a charge is skipped if the old card has one from the
//     same merchant for the same amount that day, matched one to one;
//     same merchant with a different amount comes in, marked for a look;
//   - charges after the removal day come in as usual.
// A charge already in our tables is never skipped: it is simply updated.

function dayText(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  // node-postgres reads a date column as local midnight.
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, '0');
  const d = String(value.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Returns { skip, maybeSameAs }.
async function checkRelinked(db, provider, acct, t) {
  const from = dayText(acct.history_from);
  if (!from || !acct.replaces_account_id) return { skip: false, maybeSameAs: null };

  const known = await db.query(
    'SELECT 1 FROM transactions WHERE provider = $1 AND provider_txn_id = $2',
    [provider, t.providerTxnId]
  );
  if (known.rows.length) return { skip: false, maybeSameAs: null };

  const day = dayText(t.authorizedDate || t.date);
  if (day < from) return { skip: true, maybeSameAs: null };
  if (day > from) return { skip: false, maybeSameAs: null };

  const merchant = t.merchantName || t.rawDescription || null;
  const { rows } = await db.query(
    `SELECT id, amount_cents FROM transactions
     WHERE account_id = $1
       AND removed_at IS NULL
       AND part_of_id IS NULL
       AND COALESCE(authorized_date, date) = $2::date
       AND COALESCE(merchant_name, raw_description) IS NOT DISTINCT FROM $3
       AND (relink_match IS NULL OR relink_match = $4)
     ORDER BY id`,
    [acct.replaces_account_id, day, merchant, t.providerTxnId]
  );
  const same = rows.find((r) => r.amount_cents === t.amountCents);
  if (same) {
    await db.query('UPDATE transactions SET relink_match = $1 WHERE id = $2', [t.providerTxnId, same.id]);
    return { skip: true, maybeSameAs: null };
  }
  return { skip: false, maybeSameAs: rows.length ? rows[0].id : null };
}

module.exports = { checkRelinked, dayText };
