---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
Cap refusals now quote the whole run's budget in the host's dollars when the host sends `host_cap`. They omit sums and raise advice when the host names no cap or the converted minimum would not raise the displayed cap. Numeric pause fields, including `least_cap_usd`, keep the units of `max_cost_usd`.
If command history is unavailable, the refusal still pauses the run with its numeric fields and omits amounts. On runs with a host cap, agy omits the server's raise command and a final model budget refusal names no sums.
