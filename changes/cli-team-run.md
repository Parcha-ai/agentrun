---
packages: @parcha/agentrun
kind: feature
---
`agentrun team run --map AGENT --inputs FILE.jsonl --reduce AGENT` fans one agent out over a JSONL file and hands every result to a reducer agent, in one command. It does the steps the "Fan out, then combine" script in docs/cloud.md does:
- every line is checked against the map agent's input form before any run starts;
- one run per line goes out, up to `--concurrency` at once, each under an Idempotency-Key of the batch, the line's number and its text, so the same command with the same `--batch` replays what it started;
- the results are uploaded as `results.jsonl`, and one reducer run gets them in `file_ids`.

`--on-item-failure fail|collect` is the workflow map node's `onItemFailure`: `fail` (the default) starts no reduce while a line has no completed run, and `collect` gives the reducer the failed lines too. `--retry-failed` gives each failed line one new run, counted before any starts. It is a client of the existing routes: no new API.
