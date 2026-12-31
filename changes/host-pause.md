---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun, @parcha/agentrun-slack
kind: feature
---
A server's host can pause a run that waits for its person's answer: `POST /runs/{run_id}/stop?pause=question`, with a
server token that names no caller. The turn ends and no process is left, but nobody stopped the run: its wakes stand
and come after the answer, however long it takes, a lead's workers work on, and its lead reads that it asks. The read
says `pending.pause` with the question, and a message answers it as an open one, with `question_asked_at` and
`answers` too. The keys and sign-ins its launch handed it end with the turn, so that message hands them again, as a
follow-up does. Any other stop still ends all of it. `runs.host_pause` in the capabilities lists what a run may be
paused for. `agentrun claude`, `agentrun codex` and `agentrun pi` show such a run's question as an open one's, and
the next message typed there is its answer. The console keeps it under Needs you, and a phone
alert, a Slack message and an MCP task about the question stand as for an open one.
