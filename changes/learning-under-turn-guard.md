---
packages: @parcha/agentrun-serve
kind: feature
---
A run start that asks to learn (`learning: {settings}`) and is held to a turn budget (`turn_budget_v1` pinned at its start) no longer needs its own `max_cost_usd`. No cap is stored for it. Its learning work (a check's replay runs on its own key, an audit's shadow) shares what the turn's guard leaves: the guard, less what the turn spent and holds (including what the run booked that its usage hasn't caught up with yet) and what that work already took. What earlier turns spent never counts, their compile turns included. It is never more than the guard, and it is none when the turn's usage can't be read, in which case the work is dropped as `learning_bound`. With an explicit `max_cost_usd`, learning is bound by the cap as before. A start that isn't held to a turn budget still gets `400 learning_needs_cap` without both `model_key` and `max_cost_usd`, refused at the same point as before.
