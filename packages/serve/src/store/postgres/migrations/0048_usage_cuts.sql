-- Expand only. Older builds can still create and read runs without snapshots.
-- Removing the run removes its cuts. Purging leaves the run and its accounting evidence.
CREATE TABLE IF NOT EXISTS usage_cuts (
  run_id TEXT COLLATE "C" NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  sequence BIGINT NOT NULL CHECK (sequence >= 0),
  body TEXT COLLATE "C" NOT NULL CHECK (body::json IS NOT NULL),
  PRIMARY KEY (run_id, sequence)
);

UPDATE store_meta SET schema_version = 48 WHERE singleton = 1;
