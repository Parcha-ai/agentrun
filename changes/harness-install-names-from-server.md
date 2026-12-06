---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
`agentrun harness install HARNESS` now installs by the names its installed server lists, rather than by a list of its own. `agentrun-serve install-harness --list` prints them, one a line (today `goose`, `cursor`, `agy` and the recipe AgentRun ships, `antigravity`), and the command refuses any other name with that list, as before. A harness a later server adds is installable through the command with no change to it. A server too old to list its harnesses is handed the name and refuses one it does not install itself. The server's usage line now reads `install-harness HARNESS` and `install-harness --list`. Nothing else changes: `--recipe FILE` is not checked against the list, and no key-named variable reaches either call.
