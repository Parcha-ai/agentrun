---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude`, `codex`, `grok`, `muse` and `pi` say when the agent named isn't on the server. On the server's `not_found` they printed only the server's own words, which may name no agent ("not_found: Nothing is at this path."), so a wrong id read like a wrong address. They now say first that there is no agent with that id on this server and that no run was started, then the server's words, then the way out: `agentrun agents list`, with the `--base-url` and `--data` the command was given, shows the ids, or name another with `--agent`. Where the default agent is the one missing, the next step printed is the same as before. Any other 404, as a wrong address gives (the server's own "no route" too), says that the agent was not read, and why. The exit code is still 1.
