---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
A pi run on a sandbox is told when a command it started in the background ends, as a Codex or Claude Code run is: a message from the server, once, in the turn in flight or as the next one, unless a tool answer already said so. A command still running holds the run after its last terminal leaves, for up to an hour.
