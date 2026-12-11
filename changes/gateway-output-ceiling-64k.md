---
packages: @parcha/agentrun-serve
kind: fix
---
A model on serve's gateway (`AGENT_MODEL_BASE_URL`) now asks each request for up to its catalog's most output, at most 64,000 tokens, where every gateway model asked 32,000. A model the catalog lists no output max for (a gateway's own alias) keeps 32,000, and none goes below it. Particle-1 (131,072 in the catalog) and the Claude and GPT models (128,000) now get 64,000, so a long answer that was cut at 32,000 tokens (the run completed with `result.cut`, reason `output_limit`) has twice the room. pi on the Responses wire, codex and opencode on the gateway take the same ceiling; on any other route they keep their own defaults, and agy keeps its 65,536. A capped run's cap still holds each request at its worst case, now up to 64,000 output tokens on these models, and still cuts the answer it would end on (`run_failed`, `details.reason` `cap_cut`) when the cap leaves less than the request asks.
