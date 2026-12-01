---
packages: @parcha/agentrun-serve
kind: fix
---
A runner now refuses a local native connection's run at its claim when its own environment says the server serves others: `AGENTRUN_API_ONLY` on (or a value that is neither on nor off), or a public URL (`AGENTRUN_PUBLIC_URL`, `RENDER_EXTERNAL_URL`). The run fails in the run-start check's words, followed by the variable that refused it, before the CLI is launched or a session is opened. Before, only the run-start check refused it. A local source's capture (its grant, and the background sweep) is refused the same way, read from the server's environment, and its refusal names the variable too.

Behavior change: on a self-hosted server that is not API-only but has a public URL (`AGENTRUN_PUBLIC_URL` or `RENDER_EXTERNAL_URL` set), the run's start already refused a new local native run. Now a run queued before the public URL was set, and a local source granted before it, are refused too, at the claim and at the next capture, since a run's owner there need not be the person whose machine runs it. Run such a server on loopback without a public URL to use them.
