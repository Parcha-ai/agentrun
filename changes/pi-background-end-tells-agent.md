---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
A pi run on a sandbox is told when a command it started in the background ends, as a Codex or Claude Code run is: a message from the server, once, in the turn in flight or as the next one, unless a tool answer already said so. A command still running holds the run after its last terminal leaves, for up to an hour.

A sandbox pi run held with nothing to do for 10 minutes now pauses, as a Codex or Claude Code run does: it gives up its runner, and a message wakes it. `agentrun pi` stays open on a paused run: Enter wakes it, and a message typed there is sent once it is back. Its footer counts the background commands the run has going. A pi run started blank now finishes a turn that was cut when its runner was lost.

`agentrun pi` with no flags makes its agent on AgentRun cloud again: the model it named was refused there. A message typed before the terminal has attached is now sent once it has, where it stayed in the editor with no word.
