---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: feature
---
For protected turns, the in-process runner can now save a sealed record linking a submitted fal job to its reservation. If the link cannot be verified or saved, the original booking and normal settlement still apply. Saving a record grants no tool access and starts no polling.
