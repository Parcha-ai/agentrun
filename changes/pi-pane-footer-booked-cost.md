---
packages: @parcha/agentrun-serve
kind: fix
---
A pi pane's footer shows the cost the run booked. When OpenRouter states what an answer cost, the run books that figure, but pi priced the same tokens at the model's list price, so its footer and session file showed a different total: on particle-1 during OpenRouter's promotion, about 3x the run's. The pane's extension now sets each answer's cost to the figure OpenRouter states, read by the same rule the run's model proxy books it by (with your own provider key, OpenRouter's fee plus the provider's charge). An answer that states no cost keeps the list price, which is what the run books for it, and a stopped answer stays as pi priced it. The run's cap still holds each request at the list price.
