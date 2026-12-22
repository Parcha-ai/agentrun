---
packages: @parcha/agentrun
kind: feature
---
On AgentRun cloud, a plain `agentrun claude` or `agentrun codex` now starts on the model you set for that tool yourself: `ANTHROPIC_MODEL`, `model` in your Claude Code user settings or `ANTHROPIC_DEFAULT_MODEL` (each variable from your shell or those settings' `env`), and `model` in your Codex config. It is saved on the agent the CLI made for you, as a new revision, with nothing else changed, the start says so, and the run starts on that revision, so another terminal's start at the same moment cannot change its model. A model the server does not offer is said in one line with the model the run uses instead, and the run starts. An agent you name with `--agent` or a variable, and an agent on a server of your own, keep their model.
