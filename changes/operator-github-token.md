---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run started with `"github": "operator"` gets a GitHub installation token from its operator's launch hook, and every shell command of the run is handed it in its own environment, so `git push` and `gh` work in the agent's shell. The server asks the hook (`{"kind": "github_token", ...}`, signed as every hook ask is, 10 s bound) before a command when the run holds no token or its token has under 30 minutes left. The command gets `GH_TOKEN`, `GH_PROMPT_DISABLED=1`, `GIT_TERMINAL_PROMPT=0` and a credential helper for https://github.com as `GIT_CONFIG_*` entries appended after any it already has; nothing is written to a file or a command line.
- `GET /v2/capabilities` shows `features.github_operator: true` only on a server with a launch hook. `POST /v2/agents/{id}/runs` and `POST /v2/runs` refuse any other value with 422 `not_an_option`, and the field on a server without a hook with 422 `not_allowed`. The run keeps it across continuations and claims, and its read shows it.
- A hook answer other than `200 {"token", "expires_at"}` (an `unavailable` answer, another status, no answer in 10 s) gives no token: the command runs without GitHub's variables, and the run asks again no sooner than 60 s later.
- Each token is cut from the timeline, the journal, traces and logs, and revoked at GitHub when the claim lets the run go. Hand each run its own token: a token shared between runs stops working when the first is let go.
- Not covered: a run under a bash policy (`read-only` turns git's transports off), a computer with no shell, and Codex's experimental TUI pane. A background process keeps the token it started with.
