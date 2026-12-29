---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
A run's start and a message take `onepassword_token`, the run's own 1Password service account token (`capabilities.features.run_onepassword`), and the box image now carries `op`, the 1Password CLI's shim, so `op read` and `op run` work in a run's box.
- The token is sealed with the run's launch like `model_key`, erased when the run ends, and never in the run's body, timeline, view, logs or idempotency fingerprint. Each claim carries it into the run's redactor before any command runs (raw, base64 and hex are cut), then hands it to every shell command of the run as `OP_SERVICE_ACCOUNT_TOKEN` in that command's own environment. Nothing writes it to disk. A shell under a bash policy gets none.
- The claim's 1Password references are read with the run's token, never the runner's own `OP_SERVICE_ACCOUNT_TOKEN` or the saved one; a launch that does not open refuses rather than falling back. A message's replacement token applies from the run's next claim, to its commands and its references alike, even when it lands while a claim is still being set up. Each store's claims keep their own token, so two servers in one process never share one.
- While a runner of an earlier release that does not know the token is there, a start or a message that brings one is 503 `unavailable`, and `capabilities.features.run_onepassword` is false.
- On an API-only server (`AGENTRUN_API_ONLY=1`), a run that brings no token of its own reads no 1Password: the server's own token is never a fallback there. A self-hosted server keeps its own token for such runs.
- The shim moved from `box/dev/op` to `box/op` and joins the box recipe with `unzip` and `gpgv`, so the box image, its E2B template and its Daytona snapshot get a new hash. The dev image, built FROM the box image, gets it from there. The shim itself is unchanged.
