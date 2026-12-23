---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A Grok Build session goes on after its first turn on a host that gives each start its own folder, as AgentRun's server does. Before, every later turn there failed with `session/prompt failed: Invalid params`: Grok goes on in the folder it saved with the session, whatever folder it is given on load, and that folder was gone. Each start now names its own work folder in the sessions it restores, and Grok's `data.sqlite`, which held a second copy of the old folder, is no longer kept between starts. The `beforeStart` option of `acpAdapter` is also given the start's HOME and work folder.
