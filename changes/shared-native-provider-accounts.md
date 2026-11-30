---
kind: feature
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-acp
---

Hosts can manage sealed native provider accounts in an explicit workspace and authorize individual imported agents without copying credentials. Each run pins both its agent grant and account generation; rotation and revocation fence old users. Explicit Antigravity checks are reusable only for the same account generation, installed harness and model, and durable request reservations prevent paid replay. Standalone agent credentials remain compatible. Delegated Antigravity runs use a verified, read-only public installation under UID isolation. A changed tree or missing delegated credential refuses native startup. Public installation checks read current file bytes even when filesystem timestamps remain unchanged. Native provider keys enter the CLI only through stdin or a file, with nonsecret response metadata retained and key material masked; typed run and follow-up requests carry their exact nonsecret credential reference. Programmatic and CLI hosts apply the same explicit credential switch to their runner. Native credential scoping retains saved tool keys without making them enumerable. Account and standalone verification follow the current managed model, while preparation verifies the incoming source model; an unverified model is refused before a run is created.

Standalone verification records without a model require a new explicit check; prior request identities never initiate another paid check.
