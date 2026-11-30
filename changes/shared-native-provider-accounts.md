---
kind: feature
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-acp
---

Hosts can manage sealed native provider accounts in an explicit workspace and authorize individual imported agents without copying credentials. Each run pins both its agent grant and account generation; rotation and revocation fence old users. Explicit Antigravity checks are reusable only for the same account generation, installed harness and model, and durable request reservations prevent paid replay. Standalone agent credentials remain compatible. Delegated Antigravity runs use a verified, read-only public installation under UID isolation. A changed tree or missing delegated credential refuses native startup.
