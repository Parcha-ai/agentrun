-- The store's schema on Postgres, version 47: the build of the runner that made each claim (run_attempts.version), as
-- store/schema.ts keeps it on SQLite (RUN_ATTEMPTS_VERSION). Applied once, after 0046, inside the transaction migrate.ts
-- opens. Never edit this file once applied: a change is a new file. Additive: the column is nullable, and a runner of an
-- earlier build neither reads nor writes it (its claims leave it null, which the claim rule reads as no build), so it
-- keeps running on the schema this leaves.
--
-- version: the claiming runner's build, from its runners row, written in the claim's own insert; null for a claimer with
-- no row saying one, and every claim before this file. The claim rule reads it on a run handed back for its runner's
-- drain: a runner of that same build leaves the run, for a short while, to a runner of another build that is there.
--
-- Locks: the column, with no default and no check, is a change to the catalog alone; nothing here reads or rewrites
-- run_attempts' rows.
--
-- Added only where missing, so a store whose record of this file was lost applies it again unharmed.
ALTER TABLE run_attempts ADD COLUMN IF NOT EXISTS version TEXT COLLATE "C";

UPDATE store_meta SET schema_version = 47 WHERE singleton = 1;
