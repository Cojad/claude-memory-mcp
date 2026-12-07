-- Stage 4: empty scope folders created in the online editor (doc/PLAN.md 5).
-- A scope otherwise exists only while it has memory files; this keeps a folder
-- the user created (projects/<scope>/) visible until a memory is saved into it
-- or the folder is deleted. Additive only (safe to apply before the new code).
CREATE TABLE directories (
  user_id    TEXT NOT NULL REFERENCES users(id),
  -- "projects/<scope>"
  path       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, path)
);
