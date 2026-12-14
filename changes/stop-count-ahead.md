---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A stopped request on a LiteLLM gateway gets its counted input in more cases, instead of its whole input bound. Its input is counted at the gateway. That count was asked only after the stop, with one second to answer so the booking settles inside the time serve waits for it. In four of six measured stops no count landed, and the stop booked a bound 1.3 to 4 times the input.
- The count is now asked ahead: as the request leaves on a gateway the host's configuration says is LiteLLM (`AGENT_MODEL_GATEWAY_KIND=litellm`), or else as the first answer's headers carry LiteLLM's call id. At the stop it waits at most one more second for that count. A count still out after that keeps the bound, and the proxy's log says so.
- A request that is not stopped drops its count and logs nothing about it. Each request on such a gateway now asks for one count, which LiteLLM forwards to the provider's token count.
- A run's own process now sends every harness's log lines to its runner's log. These include its model proxy's lines: why a stop's count missed, and a refusal. That process runs as a user of its own, and no log collected its stderr, so those lines were lost.
