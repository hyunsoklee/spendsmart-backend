// refunds.js
// Money back that the bank labels as a transfer, like a card payment. Most of
// it is card payments, so all of it starts out skipped (categorize.js), and a
// payment taken for a refund would hide thousands of dollars of spending.
// It counts only when there is no doubt:
//   1. the same store charged the same card at least as much in the year
//      before, and that charge has not been refunded already. The refund goes
//      where that charge is filed, for the same person; or
//   2. it is one of the card's own credits, such as "Platinum Resy Credit",
//      up to $500. It goes to Other.
// Everything else stays skipped. Card payments also carry a label of their
// own, which is never looked at here.

// Never a refund, whatever else matches.
const NEVER =
  'payment|pymt|pmt|autopay|auto pay|thank ?you|transfer|deposit|points|reward|cash ?back|goodwill|courtesy|adjust|\\madj\\M|balance|\\mbal\\M|zelle|venmo|paypal';

const letters = (column) => `lower(regexp_replace(COALESCE(${column}, ''), '[^A-Za-z]', '', 'g'))`;
const day = (t) => `COALESCE(${t}.authorized_date, ${t}.date)`;
// The same store: by its id, its name, the same bank text, or a bank text that
// is the beginning of the other one's ("Korean Ai1802..." and "Korean Air ...").
// Too short a text says too little.
const sameStore = (r, c) => `(
      r_.merchant_entity_id = c_.merchant_entity_id
      OR lower(btrim(r_.merchant_name)) = lower(btrim(NULLIF(btrim(c_.merchant_name), '')))
      OR (length(${letters('r_.raw_description')}) >= 4 AND ${letters('c_.raw_description')} = ${letters('r_.raw_description')})
      OR (length(${letters('r_.raw_description')}) >= 8
          AND (${letters('c_.raw_description')} LIKE ${letters('r_.raw_description')} || '%'
               OR ${letters('c_.merchant_name')} LIKE ${letters('r_.raw_description')} || '%'))
    )`.replace(/r_\./g, `${r}.`).replace(/c_\./g, `${c}.`);

const FIND = `
  SELECT r.id, ${day('r')} AS day, COALESCE(r.merchant_name, r.raw_description) AS description, -r.amount_cents AS back_cents,
         c.id AS charge_id, ${day('c')} AS charge_day, c.amount_cents AS charge_cents, c.category_id, c.split_user_id,
         c.id IS NULL AND r.raw_description ~* '^(aplpay )?platinum [a-z ]+ credit$' AND -r.amount_cents <= 50000 AS card_credit
  FROM transactions r
  LEFT JOIN LATERAL (
    SELECT c.* FROM transactions c
    WHERE c.account_id = r.account_id AND c.amount_cents >= -r.amount_cents
      AND NOT c.excluded AND NOT c.pending AND c.removed_at IS NULL AND c.part_of_id IS NULL AND c.category_id IS NOT NULL
      AND ${day('c')} <= ${day('r')} AND ${day('c')} >= ${day('r')} - 365
      AND ${sameStore('r', 'c')}
      -- What came back from that store since then, this one included, still fits in the charge.
      AND c.amount_cents >= -r.amount_cents + COALESCE((
        SELECT SUM(-b.amount_cents) FROM transactions b
        WHERE b.account_id = r.account_id AND b.id <> r.id AND b.amount_cents < 0 AND NOT b.excluded
          AND b.removed_at IS NULL AND ${day('b')} >= ${day('c')} AND ${sameStore('r', 'b')}), 0)
    ORDER BY c.amount_cents = -r.amount_cents DESC, ${day('c')} DESC, c.id DESC
    LIMIT 1
  ) c ON true
  WHERE r.amount_cents < 0 AND r.excluded AND NOT r.pending AND r.removed_at IS NULL AND r.part_of_id IS NULL
    AND r.category_source = 'auto' AND r.provider_category_primary = 'TRANSFER_IN'
    AND COALESCE(r.merchant_name, '') || ' ' || COALESCE(r.raw_description, '') !~* '${NEVER}'`;

// Looks at what this card login brought in since this was added. Part of a
// fetch (db). One at a time, so two refunds never share one charge. Marked as
// placed by hand, so that neither a rule nor the bank's updates undo it.
const SINCE = '2027-01-02';
async function countRefunds(db, connectionId, otherId) {
  let counted = 0;
  for (;;) {
    const { rows } = await db.query(
      `SELECT * FROM (${FIND}
         AND r.created_at >= $2::date
         AND r.account_id IN (SELECT id FROM accounts WHERE connection_id = $1 AND removed_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM transactions_dated d JOIN month_closes m ON m.month = date_trunc('month', d.counted_on)::date
                         WHERE d.id = r.id)
       ) f WHERE charge_id IS NOT NULL OR card_credit ORDER BY day, id LIMIT 1`,
      [connectionId, SINCE]
    );
    if (!rows.length) return counted;
    const r = rows[0];
    await db.query(
      `UPDATE transactions SET excluded = false, category_source = 'user', category_id = $2,
              split_user_id = CASE WHEN $3 THEN split_user_id ELSE $4 END, updated_at = now()
       WHERE id = $1`,
      [r.id, r.card_credit ? otherId : r.category_id, r.card_credit, r.split_user_id]
    );
    counted += 1;
  }
}

module.exports = { countRefunds, FIND };
