-- The check before 0041 (migrate.ts runs it first; each row refuses the migration in its words). 0041 joins a workflow
-- journal's document keys by U+0001 where they were joined by NUL: a key whose journal key or id already holds U+0001
-- (written \u0001 after an even number of backslashes in the stored JSON) could then name the same document as another.
-- effectKey never refused U+0001 before, so such a key is possible, if never seen. Nothing is changed here: the words
-- name the run and the document, and what to do.

SELECT format(
  'run %s keeps workflow document %s (%s) under a key that holds U+0001, which 0041 joins a journal key and an effect id '
    || 'with: end or delete that run (its journal cannot be opened after pi-durable 1.8), then start the server again',
  run_id, id, kind
) AS refusal
FROM pi_documents
WHERE kind IN ('"agentrun.effects"', '"agentrun.items"', '"agentrun.states"')
  AND family = 1
  AND key_value ~ '(^|[^\\])(\\\\)*\\u0001'
ORDER BY run_id, id;
