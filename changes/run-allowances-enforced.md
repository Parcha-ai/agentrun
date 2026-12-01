---
packages: @parcha/agentrun-serve
kind: feature
---
A run's per-provider allowances (`limits.allowances`) are now enforced. A charge draws the allowance of the provider it names first, then the run's remaining budget (the pool `time_usd` and `other_usd` add up to). An allowance never pays another provider's charge. `GET /v2/capabilities` answers `budgets: { limits: false, allowances: true }`. Before, allowances were kept and shown, and only the cap they add up to was enforced.
- A model request or paid tool call that neither its provider's allowance nor the remaining budget covers is refused before it is sent, with the cap's refusal (`spend_cap_reached`), in words that name the provider. Computer or browser time that neither covers winds the run down, as reaching the cap does.
- A model request's charge names the provider that served it, from the model gateway's answer (the deployment it was routed to). When the answer names none, the charge names the model's own provider and is marked as a fallback.
- `azure` is a provider an allowance may name.
- The split of the remaining budget between `time_usd` and `other_usd` is kept and shown, not enforced (`budgets.limits` stays `false`).
- A run without allowances is held to its cap exactly as before.
