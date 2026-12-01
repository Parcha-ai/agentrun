-- The store's schema on Postgres, version 37: the claim token a remote runner's claim was minted with (runs.claim_token_hash),
-- as store/schema.ts keeps it on SQLite (RUNS_CLAIM_TOKEN_HASH). Applied once, after 0036, inside the transaction
-- migrate.ts opens. Never edit this file once applied: a change is a new file.
-- Additive: the column is nullable, and a runner of an earlier build neither reads nor writes it. Its claims move the
-- run's epoch, which is what a token is checked with too, so a token never outlives a claim such a runner takes.
--
-- claim_token_hash: the SHA-256 (hex) of the token the runner API handed a remote runner with the run's current claim,
-- written in the claim's transaction; null for a claim a runner on the store made itself, and after a release or the run's
-- end. Added only where missing, so a store whose record of this file was lost applies it again unharmed.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS claim_token_hash TEXT COLLATE "C";

UPDATE store_meta SET schema_version = 37 WHERE singleton = 1;
