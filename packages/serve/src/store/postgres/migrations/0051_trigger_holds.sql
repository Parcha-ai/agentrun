-- The store's schema on Postgres, version 51: the trigger firings a server has in hand (trigger_holds), as store/schema.ts
-- keeps them on SQLite (TRIGGER_HOLDS). Applied once, after 0050, inside the transaction migrate.ts opens. Never edit this
-- file once applied: a change is a new file.
--
-- Expand only: a new table no earlier build reads or writes. A server of the release before drives firings without a hold,
-- as it did, so two servers count each other's only once both know this file.
--
-- No foreign key: a plain new table keeps the rollback proof (migration-rollback.ts expansion). A server drops its own
-- holds, and one it left behind counts for nothing past held_until.
--
-- Made only where missing, so a store whose record of this file was lost applies it again unharmed.
CREATE TABLE IF NOT EXISTS trigger_holds (
  trigger_id TEXT COLLATE "C" NOT NULL,
  key TEXT COLLATE "C" NOT NULL,
  holder TEXT COLLATE "C" NOT NULL,
  kind TEXT COLLATE "C" NOT NULL,
  held_until BIGINT NOT NULL,
  PRIMARY KEY (trigger_id, key, holder, kind)
);

UPDATE store_meta SET schema_version = 51 WHERE singleton = 1;
