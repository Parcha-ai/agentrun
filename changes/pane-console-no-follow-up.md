---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
A pane run's page in the console no longer offers "Ask a follow-up", which the server refused (409 `not_continuable`): a pane takes its messages in its CLI, and the page now says so, with the command that attaches (`agentrun claude --run <run id>`). While a pane waits between its person's turns, its empty timeline and its Report read "Between turns" with no spinner, instead of "The run is starting" and "Writing the answer". Mid-turn they read "Working in Codex" (or pi, Claude Code, agy). The run read carries `pane` (EXPERIMENTAL, pane/3), the CLI a pane run is a session of, absent on every other run.
