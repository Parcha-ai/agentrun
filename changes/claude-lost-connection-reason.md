---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: fix
---
A Claude Code run whose connection to its model broke off at every try now says so in a field: `details.reason` on its error is `model_not_answering`, in place of `harness_error`, and so is `cause` on its `run_ended` line. A refusal by the model's provider keeps its own reason and status.
