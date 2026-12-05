---
packages: @parcha/agentrun-dsl, @parcha/agentrun-serve
kind: feature
---
`validateWorkflow` with no `input` and no `inputKeys` now checks references against the keys the input schema's `properties` declare, and reports a break as a warning, never an error: a step reading `{answer}` after an edit renamed its producer's `as` to `answer2` gives `STATE_PATH_UNPRODUCED at /root/steps/1: ...` in `warnings`, and `ok` stays true. `POST /workflows/validate` returns the same warnings, so the editor shows them; a save still takes the workflow, and a run's start still refuses an input that does not carry the key. With `input` or `inputKeys` given nothing changes: the same findings are errors. This check runs no code node, and finds nothing after a code, map or loop node.
