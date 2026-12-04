---
packages: @parcha/agentrun-harness-acp
kind: fix
---
Two more ways an agy run completed on an error agy wrote up as its answer now fail it. A turn's stream that began 200 and ends in the gateway's error event counts as a failed request: as the status the error names when none of the model's words came before it (400 and 500 end the run at once, 429 and 503 on the 9th in a row), and as one agy asks again whatever its code when some did (measured on agy 1.5.14: it retries those 9 times, its answer each try's partial words then the error). A turn's stream that ends clean starts the count again. A turn's request the proxy refuses before it is sent (a provider-hosted tool, a provider-fetched part, a cache, a thinking level it does not send) ends the run with `model_request_refused`, in the refusal's words, with or without a gateway. A side call's refusal or stream error ends nothing.
- `haltOnTurnRefusal`, `streamFailureOf` and the `TurnFailure` type are exported; `agyGivesUp` takes how the request failed as a third argument.
