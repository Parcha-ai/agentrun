---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-kernel
kind: fix
---
A Muse Code or Grok Build turn whose model service keeps failing now ends in minutes, in plain words: after a step has failed for four minutes, or five of its answers gave nothing to go on with, the next try is not sent. The turn then fails as `MODEL_NOT_ANSWERING`, says what happened and to try again in a few minutes, and a message that waited is answered next. The count is kept with the turn, so a turn that goes on after its process was lost goes on with it. A turn whose answer was cut at the model's output limit fails as `MODEL_OUTPUT_LIMIT` and says that. An answer that is arriving is never cut, and a service that comes back within that time is answered as before.
