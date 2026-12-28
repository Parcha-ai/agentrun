---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: feature
---
`agentrun grok` opens the stock Grok Build TUI (1.0.116) on a run of the `grok` harness: its loop and tools run in AgentRun, and the terminal, the console and the API share one conversation. It takes `--agent`, `--run`, `--task` and `--max-cost-usd`. The command fetches the pinned program from its vendor once and checks its sha256, and starts it with none of the person's keys or settings. If the command dies, Grok is ended with it and starts no agent on the machine. A server takes these terminals at `GET /v2/runs/{run_id}/attach/grok`, where it offers the `grok` harness.
