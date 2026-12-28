-- The store's schema on Postgres, version 52: when a run's computer was first connected to (computer_intervals.connected_at),
-- as store/schema.ts keeps it on SQLite (COMPUTER_INTERVALS). Applied once, after 0051, inside the transaction migrate.ts
-- opens. Never edit this file once applied: a change is a new file.
--
-- Expand only: a nullable column with no default, so no row is rewritten. A build of the release before names its columns
-- and leaves this one null, which reads as "not kept", never as "never connected" (0, written by this build's inserts).
--
-- Added only where missing, so a store whose record of this file was lost applies it again unharmed.
ALTER TABLE computer_intervals ADD COLUMN IF NOT EXISTS connected_at BIGINT;

UPDATE store_meta SET schema_version = 52 WHERE singleton = 1;
