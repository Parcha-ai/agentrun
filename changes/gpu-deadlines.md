---
packages: @parcha/agentrun-serve
kind: feature
---
For runs with live usage and turn budgets enabled, GPU starts require current funding and a priced, positive deadline. The server counts concurrent GPUs and the host's other running costs against available room, with 50 seconds reserved for stopping. A stale reading cannot extend the timer. On expiry the server requests release and waits for confirmed cleanup and fresh room before automatic work can resume. This local stop creates no balance pause.

When a new start receives the same room revision, the server asks once for updated net room for the combined GPU set. The optional `refresh_after_revision` field names the revision to exceed. If the host returns the same revision again or the refresh times out, the start is refused before dispatch and can be retried. The running GPUs keep their deadline.

If a claim handoff or turn change occurs while a GPU start is pending, the server requests release of all GPUs in the run. This can interrupt work already running on other GPUs.

If a successful start has a saved provider ID but its usage interval is missing, the server keeps the original deadline or shortens it. Cleanup uses that ID and blocks purge until the provider confirms billing has stopped.

Protected GPU starts (`live_usage_v1` with `turn_budget_v1`) require a runner in the server process. A separate `agentrun-serve runner --data DIR` process cannot reach the server's funding check or receive its stop signal. The server accepts the run, but the runner refuses the GPU start before contacting the provider and reports “The GPU start has no current room within its deadline. Retry after room is refreshed.”

Before enabling protected GPU starts with separate runners, add cross-process admission and stop delivery or refuse these runs at launch.
