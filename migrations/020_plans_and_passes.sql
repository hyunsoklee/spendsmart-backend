-- 020_plans_and_passes.sql
-- Balanced budget changes, the month plan, edit and send back, and passes.
--
-- change_requests gains:
--   lines      what a change does, line by line, for showing it:
--              [{"tag": "category:12", "name": "Dining", "was": 500, "now": 600}]
--   pass_id    set on a change made with a pass (saved straight away, status
--              approved), so the others see it under "Made with Hyunsok's pass"
--   countered  a new status: the approver edited the request and sent it back;
--              the edited one is a new request from the approver
--
-- passes: someone may change budgets and planned savings without an OK until
-- the end of until_day (home time zone). Either side can end it early.
-- pass_seen: who has tapped Got it on a pass that has ended.

ALTER TABLE change_requests ADD COLUMN lines jsonb NOT NULL DEFAULT '[]';
ALTER TABLE change_requests DROP CONSTRAINT change_requests_status_check;
ALTER TABLE change_requests ADD CONSTRAINT change_requests_status_check
  CHECK (status IN ('waiting', 'applying', 'approved', 'declined', 'cancelled',
                    'replaced', 'lapsed', 'dropped', 'countered'));

CREATE TABLE passes (
  id         serial PRIMARY KEY,
  holder_id  integer NOT NULL REFERENCES users(id),
  until_day  date NOT NULL,
  granted_by integer REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at   timestamptz,
  ended_by   integer REFERENCES users(id)
);
CREATE INDEX passes_holder ON passes (holder_id);

ALTER TABLE change_requests ADD COLUMN pass_id integer REFERENCES passes(id);
CREATE INDEX change_requests_pass ON change_requests (pass_id) WHERE pass_id IS NOT NULL;

CREATE TABLE pass_seen (
  pass_id integer NOT NULL REFERENCES passes(id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users(id),
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pass_id, user_id)
);
