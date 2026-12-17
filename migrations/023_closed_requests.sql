-- 023: requests that close on their own, shown once to the person who asked.
-- closed_kind: impossible (could not be made), applied_first (someone's change
-- to the same item applied first), plan_changed (a month plan out of date),
-- lapsed (not answered in its month). NULL: dropped or lapsed quietly.
ALTER TABLE change_requests
  ADD COLUMN closed_kind text,
  ADD COLUMN closed_note text,
  ADD COLUMN closed_by integer REFERENCES users(id);
ALTER TABLE change_requests
  ADD CONSTRAINT change_requests_closed_kind_check
  CHECK (closed_kind IS NULL OR closed_kind IN ('impossible', 'applied_first', 'plan_changed', 'lapsed'));
