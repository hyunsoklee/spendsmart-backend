-- 018: linking a removed card again without doubling its charges
--
-- When a new card arrives that matches a removed one (same provider, bank,
-- card name and last four), it records which card it replaces and, if the
-- old card's charges were kept, the day from which its charges come in:
-- the removal day, in the household's time zone. If the old charges were
-- deleted, history_from stays empty and the full history comes in.

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS relink_match text;  -- the new card's charge this old charge stood in for

CREATE OR REPLACE FUNCTION match_removed_card() RETURNS trigger AS $$
DECLARE
  old_card record;
BEGIN
  IF NEW.replaces_account_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT o.id, o.removed_at, o.charges_removed INTO old_card
  FROM accounts o
  JOIN connections oc ON oc.id = o.connection_id
  JOIN connections nc ON nc.id = NEW.connection_id
  WHERE o.removed_at IS NOT NULL
    AND o.connection_id <> NEW.connection_id
    AND oc.provider = nc.provider
    AND oc.institution_id IS NOT DISTINCT FROM nc.institution_id
    AND o.name = NEW.name
    AND o.mask IS NOT DISTINCT FROM NEW.mask
    AND NOT EXISTS (SELECT 1 FROM accounts x WHERE x.replaces_account_id = o.id)
  ORDER BY o.removed_at DESC
  LIMIT 1;
  IF FOUND THEN
    NEW.replaces_account_id := old_card.id;
    NEW.history_from := CASE
      WHEN old_card.charges_removed THEN NULL
      ELSE (old_card.removed_at AT TIME ZONE household_time_zone())::date
    END;
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS accounts_match_removed ON accounts;
CREATE TRIGGER accounts_match_removed
  BEFORE INSERT ON accounts
  FOR EACH ROW EXECUTE FUNCTION match_removed_card();
