---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: feature
---
The OpenCode adapter can send a session's model requests to a person's OpenCode Go plan (`provider.go`). The usage is booked as the plan's, and a turn ends when the plan stops paying: at a used-up limit, or at the first answer the person's own balance paid for. AgentRun Server has the route, and nothing selects it yet, so no run changes.
- In the kernel, a proxy policy may say that a successful answer was not paid for by the plan (`ProviderPolicy.pastPlan`), and a plan's limit may say what paid in its place (`PlanLimit.paidFrom`).
