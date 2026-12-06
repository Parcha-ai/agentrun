---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A run's start takes `raises: "never"` (POST /agents/{agent_id}/runs and POST /runs, `capabilities.budgets.raises`, raises/1). It is for a host that never raises a run's budget while the run is paused at its cap (it ends such a run instead). A paid tool call the run's cap or its provider's allowance refuses for room is then answered to the agent with the refusal, and the run goes on without it. Without the field, the run pauses and waits for a raise that never comes. This covers a fal job, a priced MCP or monid call, a web call and a browser call, on an agent's run and on a workflow's call node.
- The agent reads `spend_cap_reached: Not sent: <call> could cost up to $X (<basis>), more than this run has left for it`. On a run with allowances it also reads the provider's allowance and the run's remaining budget. It ends `Nothing was sent or charged, and this run's budget will not be raised: go on without <call>.` No raise is named.
- Unchanged either way: a refused model request still parks the run for a raise; computer or browser time the cap no longer covers still winds the run down; a refusal for good still ends it. A run without the field pauses in the same words as before.
- A raise (PATCH /runs/{run_id}) is still taken. The run read serves `raises` when the start gave it. Any other value is 422 `not_an_option` at `raises`, and a server without `capabilities.budgets.raises` refuses the field (422 `not_allowed`).
