---
packages: @parcha/agentrun-computer
kind: fix
---
Agent37 size presets include disk capacity in discovery and send that capacity when the computer starts. A request that leaves CPU or memory unspecified keeps the template's disk setting.
