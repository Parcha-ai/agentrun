PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE agents (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  description      TEXT,
  created_at       TEXT NOT NULL,
  current_revision TEXT REFERENCES revisions(id)
);
CREATE TABLE archive_changes (
  seq      INTEGER PRIMARY KEY,
  kind     TEXT NOT NULL CHECK (kind IN ('agent', 'run')),
  id       TEXT NOT NULL,
  archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
  at       TEXT NOT NULL
);
CREATE TABLE revisions (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL REFERENCES agents(id),
  parent_id  TEXT REFERENCES revisions(id),
  kind       TEXT NOT NULL CHECK (kind IN ('agentic', 'workflow')),
  body_json  TEXT NOT NULL,
  note       TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE run_imports (
  run_id  TEXT PRIMARY KEY REFERENCES runs(id),
  source  TEXT NOT NULL CHECK (source IN ('claude-code', 'codex', 'pi')),
  session TEXT NOT NULL,
  at      TEXT NOT NULL,
  UNIQUE (source, session)
);
CREATE TABLE run_metrics (
  run_id       TEXT PRIMARY KEY REFERENCES runs(id),
  input        INTEGER NOT NULL,
  cache_read   INTEGER NOT NULL,
  cache_write  INTEGER NOT NULL,
  output       INTEGER NOT NULL,
  requests     INTEGER NOT NULL,
  unmetered    INTEGER NOT NULL,
  active_ms    INTEGER,
  effort       TEXT,
  model        TEXT,
  models_json  TEXT NOT NULL,
  cost_usd_est REAL,
  cost_basis   TEXT,
  at           TEXT NOT NULL
);
CREATE TABLE run_tool_metrics (
  run_id TEXT NOT NULL REFERENCES run_metrics(run_id),
  tool   TEXT NOT NULL,
  calls  INTEGER NOT NULL,
  errors INTEGER NOT NULL,
  PRIMARY KEY (run_id, tool)
);
CREATE TABLE runs (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL REFERENCES agents(id),
  revision_id TEXT NOT NULL REFERENCES revisions(id),
  state       TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed', 'stopped', 'escalated')),
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  cost_usd    REAL,
  summary     TEXT
);
CREATE TABLE skills (
  sha256  TEXT PRIMARY KEY,
  content TEXT NOT NULL
);
CREATE INDEX archive_changes_by_item ON archive_changes(kind, id, seq);
CREATE INDEX runs_by_agent ON runs(agent_id, started_at);
CREATE INDEX runs_by_state ON runs(state);
CREATE TRIGGER archive_changes_are_kept BEFORE DELETE ON archive_changes
BEGIN SELECT RAISE(ABORT, 'an archive change is written once'); END;
CREATE TRIGGER archive_changes_are_written_once BEFORE UPDATE ON archive_changes
BEGIN SELECT RAISE(ABORT, 'an archive change is written once'); END;
CREATE TRIGGER imported_runs_stay_ended BEFORE UPDATE ON runs WHEN EXISTS (SELECT 1 FROM run_imports i WHERE i.run_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'an imported run is read-only'); END;
CREATE TRIGGER revisions_are_written_once BEFORE UPDATE ON revisions
BEGIN SELECT RAISE(ABORT, 'a revision is written once'); END;
CREATE TRIGGER run_imports_are_kept BEFORE DELETE ON run_imports
BEGIN SELECT RAISE(ABORT, 'an import is written once'); END;
CREATE TRIGGER run_imports_are_written_once BEFORE UPDATE ON run_imports
BEGIN SELECT RAISE(ABORT, 'an import is written once'); END;
PRAGMA user_version = 1;
COMMIT;
