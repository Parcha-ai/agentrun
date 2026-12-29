---
packages: @parcha/agentrun-serve
kind: feature
---
A Claude Code, Codex or OpenCode run that carries its own 1Password token (`onepassword_token`) is told one line after its instructions: "When you use 1Password, prefer `op run` to `op read`, and never print, save or repeat a secret value." A run with no token, or whose agent has a bash policy (its commands get no token), is told nothing.
