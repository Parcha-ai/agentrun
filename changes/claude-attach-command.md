---
packages: @parcha/agentrun
kind: feature
---
`agentrun claude [--agent AGENT_ID | --run RUN_ID]` starts a regular run of an agent on the `claude-agent` harness, or attaches to one still going, and opens the stock Claude Code TUI on it as a client. The run's loop and tools run in AgentRun on the run's model and cap; each turn typed in the TUI goes to the run.
The TUI is the version the harness pins (Claude Code 2.1.286): `--claude PATH`, else `CLAUDE_BIN`, else `claude` on PATH when it is that version, else the Agent SDK's platform package, fetched once into `~/.cache/agentrun/claude/` and checked against its pinned integrity before it is unpacked. The CLI's token stays in the CLI: the TUI gets neither it nor an Anthropic key. A run the command started that never attached is cancelled; a refused attach says the server's words; the run's end closes the TUI and says so. The TUI's header shows the box's folder and the run's model (on a new run, from its first reply). `agentrun codex` and `agentrun claude` now share one pinned-package fetch (`lib/pin.mjs`) and one agent choice.
