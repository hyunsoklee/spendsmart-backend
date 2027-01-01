-- 026: a new password with a code from someone in the household, and cards
-- linked from the app.

-- Made by another approver, entered under Forgot password. Only a hash of the
-- code is kept. Works once, for an hour; a newer one cancels the one before.
CREATE TABLE IF NOT EXISTS password_codes (
  id            serial PRIMARY KEY,
  user_id       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash     text NOT NULL,
  created_by    integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '1 hour',
  used_at       timestamptz,
  cancelled_at  timestamptz
);
CREATE INDEX IF NOT EXISTS password_codes_user ON password_codes (user_id);

-- A card login being linked from the app. The token is stored encrypted and
-- erased once the link is finished or too old to read.
CREATE TABLE IF NOT EXISTS card_links (
  id            serial PRIMARY KEY,
  user_id       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  link_token    text,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'saving', 'done', 'closed')),
  started_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS card_links_open ON card_links (user_id) WHERE status = 'open';
