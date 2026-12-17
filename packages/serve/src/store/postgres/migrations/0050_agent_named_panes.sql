-- The store's schema on Postgres, version 50: an agent's panes by name (agent_named_panes), as store/schema.ts keeps them on
-- SQLite (AGENT_NAMED_PANES). Applied once, after 0049, inside the transaction migrate.ts opens. Never edit this file once
-- applied: a change is a new file.
--
-- Expand only. agent_panes (0039) keeps one row per agent, its primary key agent_id, and this file leaves it as it is: a
-- server or runner of the release before reads and writes it as before. A build that knows this file writes both tables
-- in a pane's start: agent_named_panes (agent_id, name) -> run_id for each of the agent's panes, and agent_panes for the
-- agent's newest pane, the one an earlier build joins. It reads a live agent_panes row with no agent_named_panes row (one
-- made before this file, or by an earlier build since) as the agent's pane `main`, so no row is copied here.
--
-- No foreign key: a run's delete and purge drop its row with agent_panes' (sqlite/store.ts dropRunContent), an agent is
-- removed only once it has no runs, and every read joins runs. A plain new table keeps the rollback proof
-- (migration-rollback.ts expansion).
--
-- Made only where missing, so a store whose record of this file was lost applies it again unharmed.
CREATE TABLE IF NOT EXISTS agent_named_panes (
  agent_id TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C" NOT NULL,
  run_id TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (agent_id, name)
);

UPDATE store_meta SET schema_version = 50 WHERE singleton = 1;
