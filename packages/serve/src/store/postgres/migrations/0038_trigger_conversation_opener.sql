-- The store's schema on Postgres, version 38: the firing opening a trigger's conversation (trigger_conversations.opener,
-- ConversationRow.opener), as store/schema.ts keeps it on SQLite (TRIGGER_CONVERSATIONS_OPENER). Applied once, after
-- 0037, inside the transaction migrate.ts opens. Never edit this file once applied: a change is a new file. Additive: the
-- column is nullable and no runner reads or writes conversations, so a runner of an earlier build keeps running on the
-- schema this leaves.
--
-- opener: the key of the firing whose run opens the conversation, written with that firing when it is recorded (or when
-- a later event of the conversation takes over from one that ended with no run), and cleared in the write that starts
-- its run; null for a conversation no firing is opening, every conversation before this file. Added only where missing,
-- so a store whose record of this file was lost applies it again unharmed.
ALTER TABLE trigger_conversations ADD COLUMN IF NOT EXISTS opener TEXT COLLATE "C";

UPDATE store_meta SET schema_version = 38 WHERE singleton = 1;
