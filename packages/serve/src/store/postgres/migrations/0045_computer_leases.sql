-- Empty on upgrade. Existing runners continue to use settings for computer ownership.
-- Cleanup must outlive a purged run, so the owner is not a cascading foreign key.
CREATE TABLE IF NOT EXISTS computer_leases (
  server_id TEXT COLLATE "C" NOT NULL,
  subject TEXT COLLATE "C" NOT NULL CHECK (subject IN ('run', 'agent', 'mount')),
  owner_id TEXT COLLATE "C" NOT NULL,
  resource_id TEXT COLLATE "C" NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  state TEXT COLLATE "C" NOT NULL,
  deadline_ms BIGINT,
  record TEXT COLLATE "C" NOT NULL CHECK (record::json IS NOT NULL),
  PRIMARY KEY (server_id, subject, owner_id, resource_id),
  CHECK ((subject = 'agent') = (resource_id = ''))
);

CREATE UNIQUE INDEX IF NOT EXISTS computer_leases_keeper ON computer_leases (server_id, owner_id)
  WHERE subject = 'run' AND state IN ('kept', 'taking');

UPDATE store_meta SET schema_version = 45 WHERE singleton = 1;
