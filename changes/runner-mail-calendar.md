---
packages: @parcha/agentrun-serve
kind: fix
---
Run mailbox operations and calendar reads on the runner. Separate run processes receive tool results while the runner keeps the account password and private calendar address. When a run stops, the runner starts no further mailbox writes and preserves the outcome of sends already in progress.
