---
packages: @parcha/agentrun-serve
kind: fix
---
A run's own `tool_settings` denies are taken as soon as every live runner is on v0.1.0-beta.573 or later, the first release whose runner reads them. The floor sat at v0.1.0-beta.580, so a start that denied anything was 503 `unavailable` (and `capabilities.features.run_tool_denies` false) on runners of 573 through 579 that already enforce the denies.
