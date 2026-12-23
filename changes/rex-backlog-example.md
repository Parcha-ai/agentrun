---
packages: repo
kind: docs
---
New example, `examples/rex-backlog`: nine coding agents clear the issues of a small web shop, and a main agent runs them, in the Rex terminal. `npm start -- OWNER/REPOSITORY` starts AgentRun, the board and a Rex server; Claude Code, Codex and Pi all run on one OpenRouter key. Each issue is one run in a Docker sandbox. Its agent hands in commits as a git bundle, and the board opens the pull request, so no agent holds a GitHub key. You watch a timeline, an issue board or a grid of terminals, answer the agents' questions as polls, read a pull request with its diff and merge it. The README shows how to add a view of your own. It needs `gh`, Docker and the Rex 1.1 preview, whose block API is experimental.
