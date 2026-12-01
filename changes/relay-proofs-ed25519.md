---
packages: @parcha/agentrun-serve
kind: feature
---
The server can sign its proofs to runners apart (a live viewer's request, a relayed dial) with an Ed25519 key, and a runner can check them with the public key alone, so a runner can no longer make a proof another runner takes. Give the server `AGENTRUN_RELAY_SIGNING_KEY` (an Ed25519 private key, PKCS#8 PEM; a secret, on the launcher's list, never a runner's or a run's) and each runner `AGENTRUN_RELAY_PUBLIC_KEY` (its public key, SPKI PEM; no secret). `deploy/README.md` shows the two `openssl` commands that make them.
- A runner with `AGENTRUN_RELAY_PUBLIC_KEY` takes the signed proof alone and refuses the HMAC proof under a key derived from the seal key. It no longer derives that HMAC key, and a run's own process is handed the public key in place of its run's HMAC key.
- A runner without it keeps the HMAC proof, and a server with the signing key sends both, so old and new runners work side by side while a deployment moves over: give the server its signing key first, then each runner the public key.
- A server whose `AGENTRUN_RELAY_SIGNING_KEY` is no Ed25519 private key stops at its start. A runner whose `AGENTRUN_RELAY_PUBLIC_KEY` is no Ed25519 public key (a private key included) fails `runner --check`, and stops at its start where it serves viewers on its live host or relays dials. Each names the variable, never the key. `runner --check` also warns where a runner holds the signing key.
