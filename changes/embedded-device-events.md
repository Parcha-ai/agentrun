---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
Reserve multiple embedded devices with `AGENTRUN_EMBEDDED_GRANTS`. A paired thermometer can trigger a run on a temperature crossing without granting control of a computer. The API and runner check the subscription and any separate device assignment before work starts. Keep the single grant for existing pairings.
