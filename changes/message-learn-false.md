---
packages: @parcha/agentrun-serve
kind: feature
---
`POST /v2/runs/{run_id}/messages` takes `learn: false`: the run's learning keeps nothing of that message, no line in the agent's `corrections.md` and no follow-up in its compile turn's traces, while the model still gets `content` as before. It is for a host that wraps the person's words in its own text and cannot send them as `said` (past its 4,000 characters, or not told apart from its own): until now such a message had its whole `content` kept as the person's correction, host text and all, and a line that size could push the person's earlier corrections out of the file's 8 KB. `learn: false` with `said` is 422 `input_invalid`, `not_allowed` at `learn`, and a `learn` that is not a boolean is `wrong_type` there; nothing is written. `learn: true` is the same as leaving it out. `GET /v2/capabilities` says a server takes it: `features.messages.learn: true`. The generated clients carry the field.
