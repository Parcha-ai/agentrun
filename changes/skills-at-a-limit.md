---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: docs
---
The agentrun-cli skill (in its new `references/limits.md`) and the agentrun-serve skill say what an agent does when AgentRun cloud refuses a run for the plan's limit or the workspace's balance. They cover the 429 `rate_limited` refusals (`concurrency_limit_exceeded`, `agentrun_rate_limited`), 402 `insufficient_credits` and 403 `entitlement_required`, and the fields a top-up refusal carries: `tier`, `next_tier` (`name`, `limit`, `auto_topup_min_usd`), `balance_usd`, `top_up_url` and `next_action.url`. When a fan-out hits one, the agent stops starting runs and tells the person their plan and what the next one unlocks. It opens `top_up_url` for them and never asks for payment details in chat. The serve skill's 429 line now separates a local server's own cap from the cloud plan's.
