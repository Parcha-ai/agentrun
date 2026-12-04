---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: feature
---
A Codex run on a model Codex runs no code mode for gets the host's `codemode`, as Claude Agents and pi runs do. Codex runs its own code mode only on a model its pinned catalog marks code-mode only (gpt-6-luna, gpt-6.1-sol, gpt-5.6-sol, ...). On any other model (gpt-6.1-terra, gpt-6.2-sol, gpt-6.2-astra, gpt-5.5, a gateway's or a route's own id) Codex offers each tool on its own and no code mode, so such a run with no computer could run no code at all. The script runs on the same engine (QuickJS-WASI, or Monty for Python), through the same gate and journal, as on the other harnesses. On a code-mode model nothing changes: Codex's own code mode runs the scripts and the host offers no `codemode` beside it.
- `AgentAdapter.ownCodemode(spec)` (kernel): a harness whose facts give it a code mode of its own says whether it runs this session's scripts there; absent, the facts decide as before.
- `codexRunsCodeMode(model)` and `CODE_MODE_CATALOG` (Codex adapter): the pinned catalog and the rule Codex finds a model id by (the longest catalog id it starts with, else the same after one `<namespace>/`). A test checks both against the pinned binary, so a Codex bump that changes them fails CI.
- The desktop and phone skills name `computer_op` only for a session whose tools have no `codemode` (Codex on a code-mode model), and tell Codex on any other model it has `codemode`. The API's description of a desktop's `surface: code` says the same.
