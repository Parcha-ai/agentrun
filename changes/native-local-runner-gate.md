---
packages: @parcha/agentrun-serve
kind: fix
---
A runner now refuses a local native connection's run at its claim when its own environment says the server serves others: `AGENTRUN_API_ONLY` on (or a value that is neither on nor off), or a public URL (`AGENTRUN_PUBLIC_URL`, `RENDER_EXTERNAL_URL`). The run fails in the run-start check's words before the CLI is launched or a session is opened. Before, only the run-start check refused it. A local source's capture (its grant, and the background sweep) is refused the same way, read from the server's environment.
