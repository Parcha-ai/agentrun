-- The store's schema on Postgres, version 42: why a claim handed its run back when that was no death of its process
-- (run_attempts.fault), as store/schema.ts keeps it on SQLite (RUN_ATTEMPTS_FAULT). Applied once, after 0041, inside the
-- transaction migrate.ts opens. Never edit this file once applied: a change is a new file. Additive: the column is
-- nullable and a runner of an earlier build neither reads nor writes it (it fails a run whose step the store failed at
-- once), so it keeps running on the schema this leaves.
--
-- fault: store, written by a store fault's hand-back (a deadline, a lock, a lost connection: a fault a retry can mend) in
-- its release's own transaction; null for every other claim, and every claim before this file. Each claim counts its
-- turn's earlier ones in its own transaction, with its deaths, so a turn the store keeps failing ends after its resumes
-- across every runner.
--
-- Locks: as 0041's. The column, with no default, is a change to the catalog alone, and its check is added NOT VALID, so
-- nothing here reads run_attempts' rows; the server validates the check after the migration's transaction commits
-- (migrate.ts validateChecks), under SHARE UPDATE EXCLUSIVE, which no claim or release waits on.
--
-- Added only where missing, so a store whose record of this file was lost applies it again unharmed.
ALTER TABLE run_attempts ADD COLUMN IF NOT EXISTS fault TEXT COLLATE "C";

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'run_attempts'::regclass AND conname = 'run_attempts_fault_check') THEN
    ALTER TABLE run_attempts ADD CONSTRAINT run_attempts_fault_check CHECK (fault IS NULL OR fault = 'store') NOT VALID;
  END IF;
END
$$;

UPDATE store_meta SET schema_version = 42 WHERE singleton = 1;
