---
packages: @parcha/agentrun
kind: feature
---
`agentrun pi [--agent AGENT_ID | --run RUN_ID] [--task TEXT]` starts a regular run of an agent on the pi harness whose computer is a sandbox, or attaches to one still going, and draws it in pi's own TUI as a client. The run's loop and tools run in AgentRun on the run's model and cap; each turn typed in the TUI goes to the run.
The agent is chosen as `agentrun claude` chooses its own: `--agent`, else the agent bound to the checkout's GitHub repo, else `AGENTRUN_PI_AGENT` or the agent `pi`; on AgentRun cloud, the pi agent made for you. An agent this command makes runs on a sandbox, on `particle-1` on AgentRun cloud and on the server's own model elsewhere, and any agent it runs without a sandbox is refused before a run starts. The TUI's socket carries the CLI's key in its handshake; a refused handshake ends the command in the server's words, with control characters cut, and a run the command started that the TUI never reached is cancelled. A run named with `--run` is never cancelled. Ctrl+D leaves the run going and prints how to attach again. Esc in the terminal stops the turn, and the run holds for the next message.
