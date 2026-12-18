---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
A request stopped before its first token on a LiteLLM gateway now books what was seen of it, as a stop after the first token already does. LiteLLM holds a stream's headers back until the first chunk, so such a stop had no call id to say the gateway was LiteLLM, and it booked its input bound plus the reasoning its open time could have run. On a hosted deployment three such stops booked $0.2027, $0.2377 and $0.2649, rising with the time to the stop.
- `AGENT_MODEL_GATEWAY_KIND=litellm` tells serve its gateway is LiteLLM. Serve hands that to each harness's model proxy (`ModelProxyOptions.gateway`), and a runner carries it as it carries the gateway's other settings.
- With it, a stop before the first token counts its input alone: the provider's count through the gateway where the wire has one (Gemini's), else the byte bound. The same three stops book $0.1786 on the bound.
- The count after a stop now gives up after 1 second, inside the time serve waits for a stopped turn's bookings.
- Unset, nothing changes: a response's LiteLLM call id still marks a stop after the first token.
