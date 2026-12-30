---
packages: repo
kind: ci
---
Two test rows no longer fail on a busy machine: the Codex row on a lost runner holds the calls' lines until the runner is lost, and the MCP listing row on where a waiting workspace starts decides each check's order and time itself.
