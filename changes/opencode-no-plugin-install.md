---
packages: @parcha/agentrun-serve
kind: fix
---
OpenCode no longer installs its plugin package at start. It did so in the background from the public npm registry each time it started, and npm's security audit of that install could hold a turn up for about two minutes. AgentRun loads no OpenCode plugin, so nothing is lost, and `npm install` in an agent's own commands works as before.
