---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
For runs with live usage and turn budgets enabled, GPU starts require current funding and a priced, positive deadline. The server counts concurrent GPUs and the host's other running costs against available room, with 50 seconds reserved for stopping. A stale reading cannot extend the timer. On expiry the server requests release and waits for confirmed cleanup and fresh room before automatic work can resume. This local stop creates no balance pause.

When a new start receives the same room revision, the server asks once for updated net room for the combined GPU set. The optional `refresh_after_revision` field names the revision to exceed. If the host returns the same revision again or the refresh times out, the start is refused before dispatch and can be retried. The running GPUs keep their deadline.

If a claim handoff or turn change occurs while a GPU start is pending, the server requests release of all GPUs in the run. This can interrupt work already running on other GPUs.

If a successful start has a saved provider ID but its usage interval is missing, the server keeps the original deadline or shortens it. Cleanup uses that ID and blocks purge until the provider confirms billing has stopped.

Protected GPU starts (`live_usage_v1` with `turn_budget_v1`) require a runner in the server process. A separate `agentrun-serve runner --data DIR` process cannot reach the server's funding check or receive its stop signal. The server accepts the run, but the runner refuses the GPU start before contacting the provider and reports “The GPU start has no current room within its deadline. Retry after room is refreshed.”

Before enabling protected GPU starts with separate runners, add cross-process admission and stop delivery or refuse these runs at launch.

Recovery of a saved deadline requires the same provider release support as a new start. During startup, later observations may shorten the deadline but cannot extend it before the computer is recorded.

For a generic Lambda H100, supply rates for H100, H100-SXM and H100-PCIe. Admission uses the highest rate. If any rate is missing, request a priced variant explicitly. A cheaper delivery retains the original deadline and is metered at its own price. An unexpected model triggers immediate release and a warning. Its separate live GPU line carries `unexpected_variant` and `admitted_hold_micros`. The billing host must limit the customer charge to that hold and absorb any excess provider minimum.

If the saved admission amount is missing for an unexpected delivery, the server logs an error and omits `admitted_hold_micros`. The full measured cost counts against the cap. Compute usage stays incomplete pending review.

All attempt lines for one unexpected GPU delivery share an opaque `delivery_key`. The billing host must apply `admitted_hold_micros` once to the cumulative charge for that key, including across turns.

Protected runs require an explicit GPU request for GPU snapshots. Failed preparation keeps the deadline active until cleanup is confirmed. An unexpected delivery without a price appears in live usage and blocks final usage.
