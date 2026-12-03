-- The store's schema on Postgres, version 38: an agent's one live pane (agent_panes, runner/pane-loop.ts; EXPERIMENTAL),
-- as store/schema.ts keeps it on SQLite (AGENT_PANES). Applied once, after 0037, inside the transaction migrate.ts opens.
-- Never edit this file once applied: a change is a new file.
-- Additive: a table no earlier build reads or writes, so a runner of an earlier build keeps running on the schema this
-- leaves. Made only where missing, so a store whose record of this file was lost applies it again unharmed.
CREATE TABLE IF NOT EXISTS agent_panes (
  agent_id TEXT COLLATE "C" PRIMARY KEY REFERENCES agents (id) ON DELETE CASCADE,
  run_id TEXT COLLATE "C" NOT NULL REFERENCES runs (id) ON DELETE CASCADE
);

UPDATE store_meta SET schema_version = 38 WHERE singleton = 1;
