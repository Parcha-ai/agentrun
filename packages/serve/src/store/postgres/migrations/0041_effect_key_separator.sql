-- The store's schema on Postgres, version 41: a workflow journal's document keys joined by U+0001, not NUL, as
-- store/schema.ts's effectKeyUpgrade makes them on SQLite (version 19). Applied once, after 0040, inside the transaction
-- migrate.ts opens. Never edit this file once applied: a change is a new file.
-- runners: breaking
--
-- pi-durable 1.8 refuses a document key holding NUL, on a write and on a read. serve's workflow store (workflow/store.ts
-- effectKey) keyed every document of agentrun.effects, agentrun.items and agentrun.states by its journal key and its id
-- joined by NUL; it joins them by U+0001 now (EFFECT_KEY_SEPARATOR). Each such key is rewritten here, so a workflow run
-- started before this file opens its journal after it. A runner of an earlier build would look its documents up under
-- the NUL key, and miss them, so the file raises the runner floor.
--
-- key_value and record keep the key as JSON text (store/journal/storage.ts encodeIndexedString, encodeJson), where a NUL
-- is the six characters \u0000. A key holds exactly one NUL (effectKey refused one in either part), so the one \u0000
-- preceded by an even number of backslashes (none, or escaped ones) is it; a \u0000 after an odd number is a backslash
-- the key held, followed by the text u0000, and is left as it is. 0041_effect_key_separator.check.sql refuses the file
-- when a key already holds U+0001, which the rewrite would make ambiguous. No other column holds a document key: the
-- commit log (pi_commit_writes) keeps a document's value, never its address, and a driver document (agentrun.driver)
-- is keyed by the journal key alone.
UPDATE pi_documents
SET key_value = regexp_replace(key_value, '(^|[^\\])((?:\\\\)*)\\u0000', '\1\2\\u0001'),
    record = regexp_replace(record, '(^|[^\\])((?:\\\\)*)\\u0000', '\1\2\\u0001')
WHERE kind IN ('"agentrun.effects"', '"agentrun.items"', '"agentrun.states"')
  AND family = 1
  AND key_value ~ '(^|[^\\])(\\\\)*\\u0000';

UPDATE store_meta SET schema_version = 41 WHERE singleton = 1;
