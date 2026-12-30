---
packages: @parcha/agentrun
kind: fix
---
`agentrun codex` says that a start cannot work before it fetches Codex or starts a run.
- With no terminal on stdin or stdout it is refused, with `--run` too: to start a run without one, use `agentrun runs start`; to send one a message, `agentrun runs message`.
- `resume` or `fork` as Codex's first word on a new run is refused: go back to a run with `agentrun codex --run RUN_ID`. After `--` the word is passed to Codex as before.
- An agent that does not exist or does not suit Codex, and a `--max-cost-usd` below the least cap the server states, are refused before Codex is fetched.
- The server's refusal of a cap names `--max-cost-usd`, without the API field or the error code.
