---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A Codex run no longer hangs when a tool's answer or a prompt holds half a character. Text cut by UTF-16 index, such as a script's `line.slice(0, 99)` through an emoji, can end in a lone surrogate, which `JSON.stringify` writes as a `\udXXX` escape. Codex's JSON-RPC reader refuses that escape: it drops the whole message, logs one line on its stderr, and answers nothing. A tool call answered that way stayed pending, so the turn sent no further model request and waited until the run was cancelled; a prompt holding one never started the turn. The harness now makes every message it sends Codex well formed first: a lone surrogate becomes U+FFFD, and whole characters of every width go out unchanged.
