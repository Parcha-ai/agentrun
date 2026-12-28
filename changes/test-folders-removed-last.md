---
packages: repo
kind: ci
---
Test folders in `runner-browser-native`, `pane-bridge`, `onepassword-codex` and `children-real` are no longer removed by an early `t.after` hook before later hooks close servers, sessions or bridges; the process's own temporary folder removes them on exit, and `packages/run-adapters-claude-agent`'s test script now loads `tmpdir-own.mjs`.
