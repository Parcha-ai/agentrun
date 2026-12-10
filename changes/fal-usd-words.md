---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job's answer says which price its `usd` is, in a new `usd_is` beside it. On the model gateway, `usd` is what the gateway's answer says it charged the run's model key: fal's price for the job. Whoever runs the gateway bills the run for it and can bill more (a hosted server adds its margin), so the answer now says it is not the run's bill, where before the model read it as the run's cost. Where the gateway's answer stated no charge, `usd_is` names the price the job was booked at (the operator's price for one job, or fal's list price for its input). On a server with its own `FAL_KEY` and no gateway, it is fal's list price for the input, the figure the run's cost books. The tool's description, its catalog line and the pending and error words name the same figure. Words only: what is held, settled and booked is unchanged.
