---
packages: @parcha/agentrun-serve
kind: feature
---
The launch hook's host can let a run go on with another version of its agent. `POST /v2/runs/{id}/messages` takes `revision` (and `effort`) beside `content`, with or without `trigger_firing`, for a run that has completed: the run keeps its id, conversation, folder, spend and cap, and from that turn on has the version's model, instructions, tools and skills. The agent is told in its instructions that it was changed.
- On Pi and Claude Code the conversation goes on. On Codex a new one starts, given the conversation so far as a note.
- With `revision`, the credentials the message hands are the run's whole: one left out leaves the run with none, except the model key, which stays until a message hands another.
- A version on another harness, computer or repository, and a run on its host's model login, are refused before anything is written, with a `details.reason`.
- `features.messages.revision` says whether a server takes it, and a run's `revision_moves` lists its moves.
