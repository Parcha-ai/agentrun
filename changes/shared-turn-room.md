---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
Protected turns reserve the same remaining budget across concurrent model requests, decisions, paid tools and computer and browser time. The host supplies fixed provider and meter rates at launch through `turn_rates`. While a missing answer is covered by its reservation, the live turn budget reports null spend and subtracts the reservation from the remaining room. A protected start without rates is refused, and a runner that cannot read them stops before spending. Isolated runners refuse protected dispatch. A caller without host authority that sends `turn_rates` now receives a forbidden response instead of an unknown-field error.
