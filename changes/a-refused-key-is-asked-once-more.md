---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
When the model gateway refuses a run's key as spent while other model requests of the same run are open, the refused request now waits for them to end and is asked once more, in a terminal too. The gateway's second answer stands: answered, the run goes on; refused again, the run waits or fails as before. Requests that come meanwhile go after the one that waits. The wait ends after ten minutes at most, and a stop ends it at once. A blocked key, or a refusal with nothing else open, is final at once as before.
