---
packages: @parcha/agentrun-serve
kind: fix
---
The `code-review` and `code-review-composio` templates run their orchestrator at `effort: low` instead of `medium`, under the same $2.00 per-run budget. A host that refuses a run whose budget is below its effort's floor, with medium's floor above $2.00, refused every run of an agent deployed from either template that named no effort. Its five quick reviewers still run at `medium` and its three deep reviewers at `high`.
