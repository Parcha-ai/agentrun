---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
Reserve multiple embedded devices with `AGENTRUN_EMBEDDED_GRANTS`. A paired thermometer can trigger a run on a temperature crossing without granting control of a computer. The API and runner check the subscription and any separate device assignment before work starts. Keep the single grant for existing pairings.

Each subscription checks the report independently. If a queue is full, retry a reading with the same id after the `429` delay while it is fresh. A clap gets `202` if any subscription accepts it so the board can share its peak with those jobs. Pending events expire when a subscription is paused or retargeted.
