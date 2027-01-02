-- 030: AI assistants that may read the household's numbers, such as Claude.
-- Reading only. Codes, keys and tokens are kept only as SHA-256 hashes.

-- The household's OK for one company's assistant, and who it covers: the
-- approvers of that moment. Someone new has not agreed, so it stops holding
-- until they do. Gone when it is disconnected.
CREATE TABLE IF NOT EXISTS assistant_oks (
  platform      text PRIMARY KEY,
  asked_by      integer REFERENCES users(id) ON DELETE SET NULL,
  people        integer[] NOT NULL,
  agreed_at     timestamptz NOT NULL DEFAULT now()
);

-- What the app shows to type into the sign-in page: once, for ten minutes.
CREATE TABLE IF NOT EXISTS assistant_codes (
  id            serial PRIMARY KEY,
  user_id       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform      text NOT NULL,
  code_hash     text NOT NULL,
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  ended_at      timestamptz
);
CREATE INDEX IF NOT EXISTS assistant_codes_live ON assistant_codes (code_hash) WHERE ended_at IS NULL;

-- An assistant registers itself before its first sign-in. Which company it is
-- follows from the only addresses it may be sent back to.
CREATE TABLE IF NOT EXISTS assistant_clients (
  id            text PRIMARY KEY,
  platform      text NOT NULL,
  return_to     text[] NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- One person's connection to one assistant.
CREATE TABLE IF NOT EXISTS assistant_links (
  id            serial PRIMARY KEY,
  user_id       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform      text NOT NULL,
  client_id     text NOT NULL REFERENCES assistant_clients(id) ON DELETE CASCADE,
  connected_at  timestamptz NOT NULL DEFAULT now(),
  last_read_at  timestamptz,
  ended_at      timestamptz
);
CREATE INDEX IF NOT EXISTS assistant_links_live ON assistant_links (platform, user_id) WHERE ended_at IS NULL;

-- grant: handed to the assistant after the sign-in page, for one minute.
-- access: sent with every question, for an hour. refresh: gets the next pair.
CREATE TABLE IF NOT EXISTS assistant_tokens (
  hash          text PRIMARY KEY,
  link_id       integer NOT NULL REFERENCES assistant_links(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('grant', 'access', 'refresh')),
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  return_to     text,
  challenge     text
);
CREATE INDEX IF NOT EXISTS assistant_tokens_link ON assistant_tokens (link_id);
