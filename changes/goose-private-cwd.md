---
packages: @parcha/agentrun-harness-acp
kind: fix
---
Goose no longer runs plugins from the run's folder. Goose 1.59.2 starts the MCP servers and hooks of every plugin in `<its cwd>/.agents/plugins/`, and no setting of its own turns that off. Goose now runs in an empty folder of the session's own. The run's tools still act on the run's folder.
- An ACP recipe can say `cwd: "private"` to run its agent in a private folder that is made empty at each start, and `refuseInCwd` to list paths that agent loads from its cwd. A start whose cwd holds one of those paths, matched case-insensitively, fails with `ACP_CWD_LOADS` and names the path. Nothing in the folder is changed. Goose's recipe sets both, with `.agents/plugins`.
- Goose no longer reads `AGENTS.md`, `.goosehints` or `.agents/skills/` from the run's folder on its own. The run's instructions and skills reach it through its prompt, as before.
