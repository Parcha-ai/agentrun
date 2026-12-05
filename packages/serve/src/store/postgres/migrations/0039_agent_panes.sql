-- The store's schema on Postgres, version 39: the panes (EXPERIMENTAL, attach-clis.ts), as store/schema.ts keeps them on
-- SQLite. agent_attaches holds a held run's live agent session that a person's own agent CLI attaches to
-- (agent-attach.ts; AGENT_ATTACHES), and agent_panes an agent's one live pane (runner/pane-loop.ts; AGENT_PANES).
-- `cli` admits every CLI a pane is built for, so a pane for another CLI needs no migration of its own; the API and the
-- runner offer only the ones this build ships (attach-clis.ts). Applied once, after 0038, inside the transaction
-- migrate.ts opens. Never edit this file once applied: a change is a new file.
-- runners: breaking
-- The tables are new, but a runner of an earlier build does not know a pane: it reads a pane run's launch without its
-- `pane` and would run it as an ordinary run, taking its input and ending it with no session to attach to. So the floor
-- rises to 39 with this file, as 0037's says: such a runner claims nothing more, hands its runs back and exits 3. Made
-- only where missing, so a store whose record of this file was lost applies it again unharmed.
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

UPDATE store_meta SET schema_version = 39 WHERE singleton = 1;
