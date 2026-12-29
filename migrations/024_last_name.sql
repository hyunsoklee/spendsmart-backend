-- 024: an optional last name, used only for the initials on the account circle.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS last_name text,
  ADD CONSTRAINT users_last_name_length CHECK (last_name IS NULL OR char_length(last_name) BETWEEN 1 AND 50);
