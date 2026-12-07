-- The store's schema on Postgres, version 40: the fetch group a run's start named (runs.fetch_group, the
-- AgentRun-Fetch-Group header), as store/schema.ts keeps it on SQLite (RUNS_FETCH_GROUP). Applied once, after 0039, inside
-- the transaction migrate.ts opens. Never edit this file once applied: a change is a new file. Additive: the column is
-- nullable and a runner of an earlier build neither reads nor writes it, so it keeps running on the schema this leaves.
--
-- fetch_group: the opaque name a server token's start named, which the run's web_fetch reads are counted under with other
-- runs' when it is in no workspace (Runs.fetchScope); null for a run started without one, every run before this file. It
-- scopes nothing. Added only where missing, so a store whose record of this file was lost applies it again unharmed.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS fetch_group TEXT COLLATE "C";

UPDATE store_meta SET schema_version = 40 WHERE singleton = 1;
