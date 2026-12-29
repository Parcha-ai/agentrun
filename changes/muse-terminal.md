---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: feature
---
`agentrun muse` opens the stock Muse Code TUI (1.5.1) on a run of the `muse` harness: its loop and tools run in AgentRun, and the terminal, the console and the API share one conversation. It takes `--agent`, `--run`, `--task` and `--max-cost-usd`. The command fetches the pinned program from its vendor once (about 500 MB) and checks its sha256, and starts it with none of the person's keys or settings. If the command dies, Muse is ended with it. A server takes these terminals at `GET /v2/runs/{run_id}/attach/muse`, where it offers the `muse` harness.
