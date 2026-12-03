---
packages: @parcha/agentrun-harness-acp
kind: fix
---
Under `"ownTools": "refused"` on Linux, the process watch no longer fails a run with `ACP_OWN_TOOL_RAN` when it reads the stdio MCP bridge between its fork and its exec. In that window a child still shows its parent's file and arguments, so the bridge looked like a process the agent started. The watch now judges a process once it has exec'd (the kernel's fork flag in `/proc/<pid>/stat`), and still reads anything it execs or starts. The agent's own process is also found only once the agent answered `initialize`. Before, a launcher script read before it ran its program (`/bin/sh launch.sh`) could be taken for the agent, and what it ran was never refused.
