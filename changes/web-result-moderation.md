---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: feature
---
Web fetches and browser reads share the host's result moderation when a launch hook is configured. Set `AGENTRUN_PAGE_GUARD=gate` to withhold refused results and retry reads when the check is unavailable. In `shadow` and `warn` the result check logs what it would withhold without delaying delivery. Set `off` to skip both page checks.
