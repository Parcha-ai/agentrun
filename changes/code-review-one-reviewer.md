---
packages: @parcha/agentrun-serve
kind: feature
---
The `code-review` template (0.5.0) runs on pi, Claude Code (`claude-agent`) and Codex, and its reviewer decides how deep to go. Every new pull request is reviewed twice, the second time by a helper where the harness allows it: on Claude Code and Codex only where the operator lists them in `AGENTRUN_SUBAGENTS_HARNESSES`, else it reviews alone. A re-review looks at the push and says of each open finding whether it is fixed. The reviewer's shell stays read-only.

Its effort goes from `low` to `medium` and its per-run budget from $2 to $5, helpers included: a host may refuse a run whose budget is below its effort's floor, and medium's can be above $2.

The answer is now `summary`, `findings` and `earlier`. `head_sha`, `risk_score`, `risk_reasons`, `coverage`, `dropped`, `resolve`, and each finding's `category`, `fingerprint` and `confidence` are gone, so anything that reads them needs to change. The package has no rules of its own any more; it still follows the repository's `CODEREVIEW.md`. `code-review-composio` is unchanged.
