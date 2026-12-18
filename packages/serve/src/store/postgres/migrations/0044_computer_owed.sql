-- The store's schema on Postgres, version 44: the computer time a claim held and its run's ledger refused to book, as
-- store/schema.ts keeps it on SQLite (COMPUTER_OWED). Applied once, after 0043, inside the transaction migrate.ts opens.
-- Never edit this file once applied: a change is a new file.
--
-- computer_owed: one row per stretch of a computer's time (from_ms to to_ms, the runner's clock, as the claim's ledger
-- steps named it) that a claim of its run held and the run's ledger refused, the claim having lost the run (its epoch no
-- longer the run's), with priced (JSON: each resource that claim booked, its figure a second and its rate). The run's
-- next claim books each with the lost claim's refs and prices, then deletes it and adds its time to
-- computer_intervals.booked_ms. Additive: no runner of an earlier build reads or writes it. The table is made only where
-- missing, so a store whose record of this file was lost applies it again unharmed.

CREATE TABLE IF NOT EXISTS computer_owed (
  provider TEXT COLLATE "C" NOT NULL,
  provider_id TEXT COLLATE "C" NOT NULL,
  from_ms BIGINT NOT NULL,
  to_ms BIGINT NOT NULL CHECK (to_ms > from_ms),
  priced TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (provider, provider_id, from_ms)
);

UPDATE store_meta SET schema_version = 44 WHERE singleton = 1;
