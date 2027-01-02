-- 029: a bank that asks for a new sign-in, and another card at a linked bank.

ALTER TABLE connections
  -- The last time the bank was found to need a new sign-in; empty when it is fine.
  ADD COLUMN IF NOT EXISTS sign_in_asked_at timestamptz,
  -- The last time Plaid got this login's charges from the bank.
  ADD COLUMN IF NOT EXISTS bank_updated_at timestamptz;

-- Plaid's page opened for a login that is linked already; empty for a new one.
ALTER TABLE card_links
  ADD COLUMN IF NOT EXISTS connection_id integer REFERENCES connections(id) ON DELETE CASCADE;
