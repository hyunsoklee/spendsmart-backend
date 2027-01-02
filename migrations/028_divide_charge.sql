-- 028: one charge divided between categories.
--
-- The bank's charge stays one row with the bank's amount. Each other part is a
-- row of its own that belongs to it (part_of_id), with its own category,
-- person and savings. transactions_dated gives the bank's row what the parts
-- leave, so everything that adds up charges counts each dollar once.
ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS part_of_id integer REFERENCES transactions(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS transactions_parts ON transactions (part_of_id) WHERE part_of_id IS NOT NULL;

-- A part is always dated, named and removed like the charge it belongs to.
CREATE OR REPLACE FUNCTION parts_follow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE transactions
  SET date = NEW.date, authorized_date = NEW.authorized_date, merchant_name = NEW.merchant_name,
      raw_description = NEW.raw_description, removed_at = NEW.removed_at, pending_of_id = NEW.pending_of_id,
      updated_at = now()
  WHERE part_of_id = NEW.id;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS parts_follow ON transactions;
CREATE TRIGGER parts_follow AFTER UPDATE ON transactions
  FOR EACH ROW
  WHEN (NEW.part_of_id IS NULL
        AND (OLD.date, OLD.authorized_date, OLD.merchant_name, OLD.raw_description, OLD.removed_at, OLD.pending_of_id)
            IS DISTINCT FROM
            (NEW.date, NEW.authorized_date, NEW.merchant_name, NEW.raw_description, NEW.removed_at, NEW.pending_of_id))
  EXECUTE FUNCTION parts_follow();

-- The same view as before (015), with what is left of a divided charge.
CREATE OR REPLACE VIEW transactions_dated AS
SELECT t.id, t.account_id, t.provider, t.provider_txn_id,
       (t.amount_cents - COALESCE((SELECT SUM(x.amount_cents) FROM transactions x WHERE x.part_of_id = t.id), 0))::integer
         AS amount_cents,
       t.currency, t.date, t.authorized_date, t.merchant_name, t.raw_description, t.provider_category,
       t.account_owner_raw, t.category_id, t.category_source, t.pending, t.pending_of_id, t.split_user_id,
       t.removed_at, t.created_at, t.updated_at, t.excluded, t.merchant_entity_id, t.provider_category_primary,
       COALESCE(t.authorized_date, p.date, t.date) AS happened_on,
       CASE
         WHEN mc.closed_at IS NOT NULL
          AND a.created_at <= mc.closed_at
          AND COALESCE(p.created_at, t.created_at) > mc.closed_at
           THEN (COALESCE(p.created_at, t.created_at) AT TIME ZONE household_time_zone())::date
         ELSE COALESCE(t.authorized_date, p.date, t.date)
       END AS counted_on
FROM transactions t
JOIN accounts a ON a.id = t.account_id
LEFT JOIN transactions p ON p.id = t.pending_of_id
LEFT JOIN month_closes mc
  ON mc.month = date_trunc('month', COALESCE(t.authorized_date, p.date, t.date))::date;
