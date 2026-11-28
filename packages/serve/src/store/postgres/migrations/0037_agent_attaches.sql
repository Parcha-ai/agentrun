-- The store's schema on Postgres, version 37: a held run's live agent session a person's own agent CLI attaches to
-- (agent_attaches, agent-attach.ts; EXPERIMENTAL), as store/schema.ts keeps it on SQLite (AGENT_ATTACHES). Applied once,
-- after 0036, inside the transaction migrate.ts opens. Never edit this file once applied: a change is a new file.
-- Additive: a table no earlier build reads or writes, so a runner of an earlier build keeps running on the schema this
-- leaves. Made only where missing, so a store whose record of this file was lost applies it again unharmed.
CREATE TABLE IF NOT EXISTS agent_attaches (
  run_id TEXT COLLATE "C" NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  cli TEXT COLLATE "C" NOT NULL CHECK (cli IN ('codex')),
  host TEXT COLLATE "C",
  port BIGINT NOT NULL,
  sealed BYTEA NOT NULL,
  at BIGINT NOT NULL,
  runner TEXT COLLATE "C" NOT NULL,
  epoch BIGINT NOT NULL,
  PRIMARY KEY (run_id, cli)
);

UPDATE store_meta SET schema_version = 37 WHERE singleton = 1;
