-- 017: removing a card keeps or deletes its charges; relinking a removed card

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS removed_at timestamptz,
  ADD COLUMN IF NOT EXISTS removed_by integer REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS charges_removed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS history_from date,
  ADD COLUMN IF NOT EXISTS replaces_account_id integer REFERENCES accounts(id) ON DELETE SET NULL;

ALTER TABLE connections
  ADD COLUMN IF NOT EXISTS disconnected_at timestamptz,
  ALTER COLUMN access_token DROP NOT NULL;

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS maybe_same_as integer REFERENCES transactions(id) ON DELETE SET NULL;

-- Savings used for a charge stay used if the charge is deleted.
ALTER TABLE savings_lines DROP CONSTRAINT savings_lines_transaction_id_fkey;
ALTER TABLE savings_lines
  ADD CONSTRAINT savings_lines_transaction_id_fkey
  FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE SET NULL;
