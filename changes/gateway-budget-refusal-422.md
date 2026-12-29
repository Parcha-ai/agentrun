---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: fix
---
A model gateway's refusal of a spent key budget is also read when it is a 422 `invalid_request_error` that names `budget_exceeded` in `litellm_error_type`. Before, a Gemini run through a gateway could end as completed on the error's text, and a Jev decision did not fail as out of budget.
