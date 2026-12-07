-- Stage 2: accounts and login (doc/PLAN.md 2, 4.1).
-- OAuth clients / grants / tokens for MCP clients live in KV (OAUTH_KV), managed by
-- @cloudflare/workers-oauth-provider. These tables hold our own accounts.

-- Login methods of a user. Accounts are never linked automatically by email:
-- an identity is attached to a user only at sign-up or by an explicit "link"
-- from a signed-in session.
CREATE TABLE identities (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          TEXT NOT NULL REFERENCES users(id),
  provider         TEXT NOT NULL CHECK (provider IN ('password', 'github', 'google')),
  -- password: lower-cased email; github: numeric user id; google: OIDC `sub`
  provider_subject TEXT NOT NULL,
  email            TEXT,
  -- github login / google name, for display only (never used for matching,
  -- except the bootstrap-admin check on the GitHub login at first sign-in)
  display          TEXT,
  -- password only: base64url PBKDF2-SHA256 hash, base64url 16-byte salt, iteration count
  password_hash    TEXT,
  salt             TEXT,
  iterations       INTEGER,
  created_at       TEXT NOT NULL,
  last_login_at    TEXT,
  UNIQUE (provider, provider_subject)
);
-- At most one identity per provider per user.
CREATE UNIQUE INDEX identities_user_provider ON identities(user_id, provider);

-- Invite codes (admin-created). Only the SHA-256 of the code is stored; the code
-- is shown once at creation.
CREATE TABLE invites (
  code_hash  TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_by    TEXT,
  used_at    TEXT
);

-- Failed password logins per (email, IP), keyed by SHA-256 of "email|ip".
CREATE TABLE login_throttle (
  key          TEXT PRIMARY KEY,
  failures     INTEGER NOT NULL,
  window_start TEXT NOT NULL
);

-- Web sessions (signed cookie carries the id; only its SHA-256 is stored, so a
-- database dump cannot be replayed as a cookie). Deleted on logout.
CREATE TABLE web_sessions (
  id_hash    TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  -- how the session was established: password | github | google
  method     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX web_sessions_user ON web_sessions(user_id);
