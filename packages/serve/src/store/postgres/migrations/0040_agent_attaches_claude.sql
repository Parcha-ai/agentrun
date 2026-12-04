-- The store's schema on Postgres, version 40: a Claude Code pane's terminal host (runner/claude-attach.ts; EXPERIMENTAL)
-- hands over through agent_attaches as a Codex or pi pane's does, under cli 'claude-agent', as store/schema.ts keeps it
-- on SQLite (AGENT_ATTACHES). Applied once, after 0039, inside the transaction migrate.ts opens. Never edit this file once
-- applied: a change is a new file.
-- Additive: the check on agent_attaches.cli only widens, so a runner of an earlier build, which writes 'codex' or 'pi',
-- keeps running on the schema this leaves. The check is replaced in a DO body only while it does not take 'claude-agent',
-- so a store whose record of this file was lost applies it again unharmed.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'agent_attaches'::regclass AND conname = 'agent_attaches_cli_check' AND pg_get_constraintdef(oid) LIKE '%''claude-agent''%') THEN
    ALTER TABLE agent_attaches DROP CONSTRAINT IF EXISTS agent_attaches_cli_check;
    ALTER TABLE agent_attaches ADD CONSTRAINT agent_attaches_cli_check CHECK (cli IN ('codex', 'pi', 'claude-agent'));
  END IF;
END $$;

UPDATE store_meta SET schema_version = 40 WHERE singleton = 1;
