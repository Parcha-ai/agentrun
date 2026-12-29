---
packages: @parcha/agentrun-serve
kind: feature
---
The `code-review` template (0.5.0) runs on pi, Claude Code (`claude-agent`) and Codex, and its reviewer decides how deep to go. By itself it runs Sonnet 5.6 on Claude Code, with an Anthropic or an OpenRouter key, or a gateway that lists it and that `ANTHROPIC_BASE_URL` names; before, it ran the server's fast model on pi. Particle 1, GPT-6.1 Terra on an OpenAI key and GPT-6.1 Terra on the ChatGPT sign-in are choices at install. Agents that exist keep their model. A re-review looks at the push and says of each open finding whether it is fixed. The reviewer's shell stays read-only. A run that ends without posting its review says so: it reads Needs review, or stays Failed, with "No review was posted. Treat this pull request as not looked at." An agent installed without the GitHub server posts nothing and completes as before.

Its effort goes from `low` to `medium` and its per-run budget from $2 to $5: a host may refuse a run whose budget is below its effort's floor, and medium's can be above $2.

The answer is now `summary`, `findings` and `earlier`. `head_sha`, `risk_score`, `risk_reasons`, `coverage`, `dropped`, `resolve`, and each finding's `category`, `fingerprint` and `confidence` are gone, so anything that reads them needs to change. The package has no rules of its own any more; it still follows the repository's `CODEREVIEW.md`. `code-review-composio` is unchanged.
