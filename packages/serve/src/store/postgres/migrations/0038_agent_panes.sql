-- The store's schema on Postgres, version 38: the panes (EXPERIMENTAL, attach-clis.ts), as store/schema.ts keeps them on
-- SQLite. agent_attaches holds a held run's live agent session that a person's own agent CLI attaches to
-- (agent-attach.ts; AGENT_ATTACHES), and agent_panes an agent's one live pane (runner/pane-loop.ts; AGENT_PANES).
-- `cli` admits every CLI a pane is built for, so a pane for another CLI needs no migration of its own; the API and the
-- runner offer only the ones this build ships (attach-clis.ts). Applied once, after 0037, inside the transaction
-- migrate.ts opens. Never edit this file once applied: a change is a new file.
-- Additive: tables no earlier build reads or writes, so a runner of an earlier build keeps running on the schema this
-- leaves. Made only where missing, so a store whose record of this file was lost applies it again unharmed.
CREATE TABLE IF NOT EXISTS agent_attaches (
  run_id TEXT COLLATE "C" NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  cli TEXT COLLATE "C" NOT NULL CHECK (cli IN ('codex', 'pi', 'claude', 'agy')),
  host TEXT COLLATE "C",
  port BIGINT NOT NULL,
  sealed BYTEA NOT NULL,
  at BIGINT NOT NULL,
  runner TEXT COLLATE "C" NOT NULL,
  epoch BIGINT NOT NULL,
  PRIMARY KEY (run_id, cli)
);

CREATE TABLE IF NOT EXISTS agent_panes (
  agent_id TEXT COLLATE "C" PRIMARY KEY REFERENCES agents (id) ON DELETE CASCADE,
  run_id TEXT COLLATE "C" NOT NULL REFERENCES runs (id) ON DELETE CASCADE
);

UPDATE store_meta SET schema_version = 38 WHERE singleton = 1;
