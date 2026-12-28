-- The store's schema on Postgres, version 53: the computers that belong to one person in one workspace (owned_computers),
-- and the codes that pair one (owned_pairing_codes), as store/schema.ts keeps them on SQLite. Applied once, after 0052,
-- inside the transaction migrate.ts opens. Never edit this file once applied: a change is a new file.
--
-- Expand only: two new tables no earlier build reads or writes. They are apart from paired_computers (0008) on purpose:
-- an earlier build takes every row there for the operator's, and never meets one of these.
--
-- owned_computers: as paired_computers, and whose it is (workspace, person). Its last unique key is how a person's
-- computers are listed.
-- owned_pairing_codes: a code's SHA-256 alone (hex), one per person and workspace, good once until expires_at; account and
-- place are what the backend calls the person and the workspace, shown at the computer before it pairs.
--
-- Made only where missing, so a store whose record of this file was lost applies it again unharmed.
CREATE TABLE IF NOT EXISTS owned_computers (
  id TEXT COLLATE "C" PRIMARY KEY,
  name TEXT COLLATE "C" NOT NULL,
  hello TEXT COLLATE "C" NOT NULL CHECK (hello::json IS NOT NULL),
  driver TEXT COLLATE "C" NOT NULL,
  labels TEXT COLLATE "C" NOT NULL CHECK (labels::json IS NOT NULL),
  token_sha256 TEXT COLLATE "C" NOT NULL UNIQUE,
  pairing_id TEXT COLLATE "C" NOT NULL UNIQUE,
  created_at BIGINT NOT NULL,
  seen_at BIGINT,
  revoked_at BIGINT,
  workspace TEXT COLLATE "C" NOT NULL,
  person TEXT COLLATE "C" NOT NULL,
  UNIQUE (workspace, person, id)
);

CREATE TABLE IF NOT EXISTS owned_pairing_codes (
  workspace TEXT COLLATE "C" NOT NULL,
  person TEXT COLLATE "C" NOT NULL,
  id TEXT COLLATE "C" NOT NULL UNIQUE,
  code_sha256 TEXT COLLATE "C" NOT NULL UNIQUE,
  expires_at BIGINT NOT NULL,
  account TEXT COLLATE "C" NOT NULL,
  place TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (workspace, person)
);

UPDATE store_meta SET schema_version = 53 WHERE singleton = 1;
