-- 019_requests.sql
-- Changes that wait for the other approvers' OK.
--
-- change_requests: one row per change asked for. The change itself is kept
-- in payload and applied, once everyone asked has said yes, by the same code
-- that saves it today.
--   replace_key  what the change is to; a newer request from the same person
--                with the same key replaces the older one
--   about        the categories, targets and charges it concerns, such as
--                'category:12'; when one of them is removed, the request is
--                dropped
--   month        the month it was asked in (home time zone); it lapses when
--                that month ends
--   status       waiting, applying (for a moment, while being applied),
--                approved, declined, cancelled, replaced, lapsed, dropped
--   seen_at      the person who asked tapped Got it on a declined request
--
-- change_request_answers: one row per approver asked, fixed when the request
-- is made. answer is null until they answer.

CREATE TABLE change_requests (
  id          serial PRIMARY KEY,
  kind        text NOT NULL,
  replace_key text NOT NULL,
  about       text[] NOT NULL DEFAULT '{}',
  payload     jsonb NOT NULL,
  title       text NOT NULL,
  detail      text NOT NULL DEFAULT '',
  month       date NOT NULL,
  asked_by    integer NOT NULL REFERENCES users(id),
  status      text NOT NULL DEFAULT 'waiting'
              CHECK (status IN ('waiting', 'applying', 'approved', 'declined',
                                'cancelled', 'replaced', 'lapsed', 'dropped')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz,
  seen_at     timestamptz
);

CREATE INDEX change_requests_open ON change_requests (status)
  WHERE status IN ('waiting', 'applying', 'declined');
CREATE INDEX change_requests_about ON change_requests USING gin (about);

CREATE TABLE change_request_answers (
  request_id  integer NOT NULL REFERENCES change_requests(id) ON DELETE CASCADE,
  user_id     integer NOT NULL REFERENCES users(id),
  answer      text CHECK (answer IN ('approve', 'decline')),
  answered_at timestamptz,
  PRIMARY KEY (request_id, user_id)
);
