-- Step-up authorization tests. Requested scopes are retained on codes and tokens so
-- a re-authorization can be graded against the client's previously requested set.
-- Rows from earlier releases keep NULL scopes, and those tokens are treated as cimd:read. (No semicolons in comments: migrate.ts splits on them.)
ALTER TABLE diagnostic_authorization_codes ADD COLUMN scope TEXT;
ALTER TABLE diagnostic_connections ADD COLUMN requested_scope TEXT;
ALTER TABLE diagnostic_connections ADD COLUMN granted_scope TEXT;
ALTER TABLE diagnostic_connections ADD COLUMN issued_at TEXT;
CREATE TABLE IF NOT EXISTS scope_challenges (
  id TEXT PRIMARY KEY NOT NULL,
  identity_id TEXT,
  token_session_id TEXT,
  client_name TEXT,
  operation TEXT NOT NULL,
  required_scope TEXT NOT NULL,
  challenged_scope TEXT NOT NULL,
  held_scope TEXT NOT NULL,
  previously_requested_scope TEXT,
  created_at TEXT NOT NULL,
  reauth_attempt_id TEXT,
  reauth_session_id TEXT,
  reauth_requested_scope TEXT,
  reauth_at TEXT,
  verdict TEXT,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_scope_challenges_identity ON scope_challenges(identity_id, created_at);
CREATE INDEX IF NOT EXISTS idx_scope_challenges_reauth ON scope_challenges(reauth_attempt_id)
