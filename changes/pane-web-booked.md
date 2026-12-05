---
packages: @parcha/agentrun-serve
kind: fix
---
A pane's paid web requests are now booked on the run's ledger, as a headless run's are. Before, a pane's web_search or web_fetch through a paid provider (Parallel) had no run ledger to book under. So it was refused unsent ("this call has no run to book its price under"), and a pane could use only keyless web providers.

Now each paid request:
- runs under the MCP call that sent it;
- is booked in the run's paid-tools session through the run booking's paid calls (`cap.tools`, as the adapter loop does);
- is judged by the cap's one rule beside the pane's model requests, and waits in the same line for room those requests hold.
- is judged under the pane's model session (`under`), as a headless run's paid calls are, so it never waits on the model request that asked for it, which may need its answer to end. A search that does not fit beside that request is refused at once in the cap's words.

So it counts against the cap and shows in `cost.tools_usd` once the run has ended. A request that can never fit is refused in the cap's words and is never sent. The pane's run row cost now includes its paid web requests. The pane reads its own model turns from the root conversation only. A later claim opens the paid-tools session at once, which books cut any paid request an earlier claim left open.

When a pane ends (a stop, a park or a failure), its web calls under way are stopped first, and no new one is sent. The end waits up to 10 s for their paid requests to settle; a request still open after that is settled at its hold, the most it may have cost, as a request that threw after it was sent is. Then the end books the run's cost. So a stop during a slow paid search never leaves that search out of the run's cost, and a provider that answers after the end books nothing twice. A claim that is lost or a runner that stops also stops the pane's web calls; what they leave open, the next claim books cut as above.
