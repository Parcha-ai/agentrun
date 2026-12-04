---
packages: @parcha/agentrun-serve
kind: feature
---
A run's start refused because its budget for model requests cannot pay for one request at the least output its harness sends (agy's) now names why in its details: `422 input_invalid` with `details: {reason: "model_budget_short", model_budget_usd, least_usd}`, both figures in dollars as numbers (`least_usd` rounded up to the cent), beside the same field (`max_cost_usd` or `limits`, reason `invalid`) and words as before. A caller tells the person what to change from the numbers, in its own words, without reading the message. The served OpenAPI document gives the three fields under `ErrorBody.details`' `x-agentrun-serve-details.input_invalid`.
