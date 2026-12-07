-- Stage 1 schema (doc/PLAN.md 4.1).
-- `files` is the single source of truth. memory_index / memory_fts are derived
-- data, maintained by application code (src/store/memories.ts) in the same
-- D1 batch as the file write, and can be rebuilt from `files` at any time.
-- identities / invites come in stage 2.

CREATE TABLE users (
  id           TEXT PRIMARY KEY,
  display_name TEXT,
  email        TEXT,
  role         TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  created_at   TEXT NOT NULL
);

CREATE TABLE preferences (
  user_id         TEXT PRIMARY KEY REFERENCES users(id),
  -- Default local-memory mode (PLAN 6): split | mcp_only | local_first
  mode            TEXT NOT NULL DEFAULT 'split' CHECK (mode IN ('split', 'mcp_only', 'local_first')),
  -- JSON object: { "<scope>": "<mode>" } per-scope overrides
  scope_overrides TEXT NOT NULL DEFAULT '{}',
  -- JSON object for future settings
  settings        TEXT NOT NULL DEFAULT '{}',
  updated_at      TEXT NOT NULL
);

-- Virtual file tree: global/<name>.md, global/MEMORY.md,
-- projects/<scope>/<name>.md, projects/<scope>/MEMORY.md
CREATE TABLE files (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       TEXT NOT NULL REFERENCES users(id),
  path          TEXT NOT NULL,
  content       TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  deleted_at    TEXT,
  delete_reason TEXT
);
-- At most one live row per (user, path). A forgotten file that is written
-- again is revived (same row, version bumped).
CREATE UNIQUE INDEX files_live_path ON files(user_id, path) WHERE deleted_at IS NULL;
CREATE INDEX files_user_path ON files(user_id, path);

-- Content of a file before each modification (restore / diff).
CREATE TABLE file_versions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id    INTEGER NOT NULL REFERENCES files(id),
  user_id    TEXT NOT NULL,
  path       TEXT NOT NULL,
  version    INTEGER NOT NULL,
  content    TEXT NOT NULL,
  -- when this version was written (files.updated_at at the time)
  written_at TEXT NOT NULL,
  -- when it was replaced
  replaced_at TEXT NOT NULL
);
CREATE INDEX file_versions_file ON file_versions(file_id, version);
CREATE INDEX file_versions_user_path ON file_versions(user_id, path);

-- Parsed fields of live memory files (not MEMORY.md).
CREATE TABLE memory_index (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL,
  scope       TEXT NOT NULL,
  name        TEXT NOT NULL,
  path        TEXT NOT NULL,                -- files.path of the memory file
  type        TEXT NOT NULL CHECK (type IN ('user', 'feedback', 'project', 'reference')),
  description TEXT NOT NULL,
  related     TEXT NOT NULL DEFAULT '[]', -- JSON array of names
  source      TEXT,                        -- chat | code-cloud | code-cli | import
  body_chars  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (user_id, scope, name)
);
CREATE INDEX memory_index_user_scope ON memory_index(user_id, scope, updated_at);

-- Full-text search. rowid = memory_index.id. trigram tokenizer so that
-- CJK text (no spaces) is searchable; terms shorter than 3 characters fall
-- back to LIKE in application code.
CREATE VIRTUAL TABLE memory_fts USING fts5(
  name,
  description,
  body,
  tokenize = 'trigram'
);
