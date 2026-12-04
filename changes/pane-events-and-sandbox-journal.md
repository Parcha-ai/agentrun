---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL, behind `AGENTRUN_EXPERIMENTAL_CODEX_TUI=1` on the server: a pane whose CLI draws its own screen (Claude Code, agy) now tells a viewer what its session does, and journals its sandbox calls.
- A terminal viewer that sends `events: true` in its hello gets JSON text frames beside the screen: `turn` right after `ready` (the session's state now), then `model` (a request through the run's proxy: start, first output, end with its duration and how it ended), `tool` (a call that runs in the sandbox: start, end with its duration and whether it worked) and `turn` (`busy` when a request or call starts while none runs, `idle` after a second with none, with the busy time). A viewer that doesn't ask gets the same frames as before.
- The sandbox MCP server's tools are journaled on the run as `sandbox.read`, `sandbox.write`, `sandbox.edit` and `sandbox.bash`, and a CLI's own shell lines through the bridge as `Bash` (Claude Code) or `shell` (agy's `!` lines): input redacted, output redacted and cut at 4,000 characters, status and duration. Before, a pane's sandbox calls left no journal entry.
- agy's `!` lines now run in the agent's sandbox, through the session's bridge. Before, agy started them in its own `$SHELL` on the runner. Claude Code's `!` lines already went through the bridge.
- Failure behavior: a sandbox call is journaled before it runs, and if that entry can't be written the call doesn't run. An end entry that can't be written doesn't change the call's answer. An event listener that throws is skipped.
