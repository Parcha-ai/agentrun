---
packages: @parcha/agentrun-serve
kind: feature
---
An image can bake agy the way it bakes Claude Code and Codex: `scripts/bake-harnesses.mjs <root> agy` lays the pinned archive at `<root>/agy@<version>-<platform>`, checks it as `agentrun harness install agy` does, leaves its binary root's and exec-only, and seals it with the archive's sha256. A server whose image holds that install runs agy from it and never from its data's install. It checks the install by its seal, without reading the binary, and refuses one that is not the build's, naming no path. Baking agy does not serve it: `AGENTRUN_SERVE_HARNESSES` still decides that.
