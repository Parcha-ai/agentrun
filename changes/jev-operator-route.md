---
packages: @parcha/agentrun-serve, @parcha/agentrun-web, @parcha/agentrun-kernel
kind: fix
---
The runner can account for Jev work admitted by a host alongside the run journal. Each settled decision counts once against the spending limit. An unknown price keeps its reservation, and a host timeout after dispatch leaves the outcome uncertain. This adds no new server setting.
