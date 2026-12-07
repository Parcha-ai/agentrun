---
packages: @parcha/agentrun-kernel
kind: fix
---
When a run's spend cap cuts a model's answer, the cap the run then names ("raise the cap to at least $X") now covers the cut answer's own bill. The cut answer is billed before the request is asked again, so the figure named before left the retry short by about that bill, and the same request was cut again at the named cap. This affects Claude Agents, Codex, Goose and pi; agy's figure already counted it. A long Claude Sonnet 5.5 answer cut on a $0.30 run that had spent $0.05 now names $1.27, where it named $1.02 and the retry was cut again at 47,931 of its 64,000 output tokens. Raised to the new figure, the request goes with all it asks, and a cent less cuts it again.
