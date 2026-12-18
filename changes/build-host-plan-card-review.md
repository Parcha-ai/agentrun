---
packages: @parcha/agentrun-serve
kind: docs
---
The hosted Build adapter of agent creation names the plan card's own action from the plan's `review.label` and links an open plan's card with `review.link`, instead of always saying **Confirm and build**. A confirmed plan gets no link and never sends the person back to its card, whose second copy would offer the build again: Runner says the agent is building and shows up in Agents. The card reads differently when the person must claim credits or verify first, or when the plan edits an existing agent. Before speaking about a plan from an earlier turn, Runner reads its current review with `get_agent_build_plan`, and says plainly when a plan can't be confirmed any more. Release 2.4.1.
