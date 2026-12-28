-- The store's schema on Postgres, version 53: the computers that live as long as a coding task (task_computers) and what
-- happened to each (task_computer_events), as store/schema.ts keeps them on SQLite (TASK_COMPUTERS). Applied once, after
-- 0052, inside the transaction migrate.ts opens. Never edit this file once applied: a change is a new file.
--
-- task_key is the task's workspace and name as one value, never null: a task's name is its workspace's own, or its own
-- among those of no workspace.
--
-- Expand only: two new tables. No server or runner of the release before reads or writes either, and no row is copied.
--
-- Made only where missing, so a store whose record of this file was lost applies it again unharmed.
CREATE TABLE IF NOT EXISTS task_computers (
  id TEXT COLLATE "C" PRIMARY KEY,
  workspace TEXT COLLATE "C",
  task_id TEXT COLLATE "C" NOT NULL,
  task_key TEXT COLLATE "C" NOT NULL UNIQUE,
  label TEXT COLLATE "C" NOT NULL UNIQUE,
  run_id TEXT COLLATE "C",
  repo TEXT COLLATE "C",
  branch TEXT COLLATE "C",
  base_commit TEXT COLLATE "C",
  template TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL,
  revision BIGINT NOT NULL,
  runner_count BIGINT NOT NULL,
  computer_count BIGINT NOT NULL,
  machine_name TEXT COLLATE "C",
  machine_id TEXT COLLATE "C",
  agent_seen_at BIGINT,
  visitor_seen_at BIGINT,
  limit_ms BIGINT NOT NULL,
  ran_ms BIGINT NOT NULL,
  running_since BIGINT,
  limit_at BIGINT,
  change_id TEXT COLLATE "C",
  change_kind TEXT COLLATE "C",
  change_holder TEXT COLLATE "C",
  change_until BIGINT,
  error TEXT COLLATE "C",
  closing_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_computer_events (
  computer_id TEXT COLLATE "C" NOT NULL,
  revision BIGINT NOT NULL,
  at BIGINT NOT NULL,
  kind TEXT COLLATE "C" NOT NULL,
  cause TEXT COLLATE "C" NOT NULL,
  detail TEXT COLLATE "C",
  PRIMARY KEY (computer_id, revision)
);

UPDATE store_meta SET schema_version = 53 WHERE singleton = 1;
