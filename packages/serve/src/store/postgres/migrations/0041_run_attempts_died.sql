-- The store's schema on Postgres, version 41: how a claim's run process died when its runner handed the run back to be
-- resumed (run_attempts.died), as store/schema.ts keeps it on SQLite (RUN_ATTEMPTS_DIED). Applied once, after 0040, inside
-- the transaction migrate.ts opens. Never edit this file once applied: a change is a new file. Additive: the column is
-- nullable and a runner of an earlier build neither reads nor writes it (it fails a run whose process died at once), so it
-- keeps running on the schema this leaves.
--
-- died: oom-kill, signal, crash, hung or gone, written by a death's hand-back in its release's own transaction; null for
-- every other claim, and every claim before this file. Each claim counts its turn's earlier ones in its own transaction, so
-- a turn whose process dies every time ends after its resumes across every runner.
--
-- Locks: the column, with no default, is a change to the catalog alone, and its check is added NOT VALID, so nothing here
-- reads run_attempts' rows. Both still take the table's ACCESS EXCLUSIVE lock, held to the end of migrate.ts's one
-- transaction (every pending file in it), so a VALIDATE here would scan the table while every claim and release waits. The
-- check binds every write from here on; the server validates it after that transaction commits (migrate.ts
-- validateChecks), under SHARE UPDATE EXCLUSIVE, which no claim or release waits on.
--
-- Added only where missing, so a store whose record of this file was lost applies it again unharmed.
ALTER TABLE run_attempts ADD COLUMN IF NOT EXISTS died TEXT COLLATE "C";

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'run_attempts'::regclass AND conname = 'run_attempts_died_check') THEN
    ALTER TABLE run_attempts ADD CONSTRAINT run_attempts_died_check CHECK (died IS NULL OR died IN ('oom-kill', 'signal', 'crash', 'hung', 'gone')) NOT VALID;
  END IF;
END
$$;

UPDATE store_meta SET schema_version = 41 WHERE singleton = 1;
