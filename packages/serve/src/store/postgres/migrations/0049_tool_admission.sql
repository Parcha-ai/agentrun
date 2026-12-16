-- Expand only. Older servers and runners read and write none of these tables.
CREATE TABLE IF NOT EXISTS tool_intents (
  run_id TEXT COLLATE "C" NOT NULL,
  turn_id TEXT COLLATE "C" NOT NULL,
  call_id TEXT COLLATE "C" NOT NULL,
  group_id TEXT COLLATE "C" NOT NULL,
  ordinal BIGINT NOT NULL,
  PRIMARY KEY (run_id, turn_id, call_id),
  UNIQUE (run_id, turn_id, group_id, ordinal)
);

CREATE TABLE IF NOT EXISTS tool_decisions (
  run_id TEXT COLLATE "C" NOT NULL,
  turn_id TEXT COLLATE "C" NOT NULL,
  group_id TEXT COLLATE "C" NOT NULL,
  generation BIGINT NOT NULL,
  decision_id TEXT COLLATE "C" NOT NULL,
  candidate TEXT COLLATE "C" NOT NULL,
  decision TEXT COLLATE "C",
  state TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (run_id, turn_id, group_id, generation),
  UNIQUE (run_id, turn_id, decision_id)
);

CREATE TABLE IF NOT EXISTS tool_outcomes (
  run_id TEXT COLLATE "C" NOT NULL,
  turn_id TEXT COLLATE "C" NOT NULL,
  call_id TEXT COLLATE "C" NOT NULL,
  sequence BIGINT NOT NULL,
  record_id TEXT COLLATE "C" NOT NULL,
  event TEXT COLLATE "C" NOT NULL,
  acknowledged BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, turn_id, call_id, sequence),
  UNIQUE (run_id, turn_id, call_id, record_id)
);

UPDATE store_meta SET schema_version = 49 WHERE singleton = 1;
