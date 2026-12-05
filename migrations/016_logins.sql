-- 016: logins, roles, sign-in sessions, invite codes

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email text,
  ADD COLUMN IF NOT EXISTS password_hash text,
  ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'approver',
  ADD COLUMN IF NOT EXISTS approval_needed boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS left_at timestamptz;

ALTER TABLE users
  ADD CONSTRAINT users_role_check CHECK (role IN ('approver', 'viewer')),
  ADD CONSTRAINT users_email_shape CHECK (email IS NULL OR email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  ADD CONSTRAINT users_email_with_password CHECK ((email IS NULL) = (password_hash IS NULL));

CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS sessions (
  id            serial PRIMARY KEY,
  user_id       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_hash      text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS invites (
  id            serial PRIMARY KEY,
  code          text NOT NULL CHECK (code ~ '^[A-Z0-9]{6}$'),
  role          text NOT NULL CHECK (role IN ('approver', 'viewer')),
  created_by    integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  used_by       integer REFERENCES users(id) ON DELETE SET NULL,
  used_at       timestamptz,
  cancelled_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS invites_open_code ON invites (code)
  WHERE used_at IS NULL AND cancelled_at IS NULL;
