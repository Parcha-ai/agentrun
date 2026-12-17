---
packages: @parcha/agentrun-serve
kind: feature
---
An embedding host can list ended runs with incomplete live usage and acknowledge missing evidence for one run before purging it. The audit survives with the tombstone. A later cost, a pending resource release or a reopened run invalidates the approval. Partial observations retain newly priced lines. On live usage runs, file cleanup follows the tombstone commit and can be retried. Age alone never prices a line or authorizes deletion. Ordinary deletion still requires final usage.
