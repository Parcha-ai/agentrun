---
packages: @parcha/agentrun-kernel
kind: fix
---
A stopped request on a LiteLLM gateway is now booked at its counted input far more often, instead of its whole input bound. Its input is counted at the gateway, and that count was asked only after the stop, with one second to answer so the booking settles inside the time serve waits for it. A gateway's count of a long prompt often takes longer than that: in four of six measured stops the count missed and the stop booked a bound 1.3 to 4 times the input.
- The count is now asked ahead: as the request leaves, on a gateway the host's configuration says is LiteLLM (`AGENT_MODEL_GATEWAY_KIND=litellm`), else as the first answer's headers carry LiteLLM's call id. At the stop it waits for that count for at most the same second.
- A count that came back with nothing is asked once more in what is left of that second. One still out after it keeps the bound, and the proxy's log says so.
- A request that is not stopped drops its count and logs nothing of it. Each request on such a gateway now asks for one count, which LiteLLM forwards to the provider's token count.
