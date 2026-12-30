---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
A run can hold a second computer beside its own, for one heavy command: of 4, 8 or 16 processors, on Modal, on the run's own cap and usage lines, with the network its launch says and a longest life of 60 minutes at its provider. Its interval row (kind `offload`) is opened before the create, so a runner that dies leaves none running: the run's next claim, its end or the janitor finds it by the label `agentrun.run.role` in the provider's own list and lets it go. A next stretch the cap has no room for lets the second computer go; the run goes on.

The tool `offload` (`{ command, size, folder?, files? }`) runs one command there for an agent granted it: the run's git repository is copied without git's settings, files that may hold secrets or links that lead out; the exit code and the end of the output come back, the whole log and the files asked for under `offload/`. It is off unless `AGENTRUN_OFFLOAD_WORKSPACES` lists the run's workspace.

A server with a launch hook asks its host before each one is made (`computer_check`: the run, its workspace and caller, the tool call, the provider, size and longest life; never the command) and tells it once the computer is gone (`computer_ended`). A refusal's words are shown to the agent as they are; any answer but a yes, or none, makes no computer, and a yes is for that one computer within a minute.
