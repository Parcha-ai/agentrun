---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: feature
---
Web fetches and browser reads share the host's result moderation when a launch hook is configured. Set `AGENTRUN_WEB_RESULT_GUARD=gate` to withhold refused results and retry reads when the check is unavailable. The default `shadow` logs what the host would withhold without delaying delivery. Set `off` to skip host checks. Page checks follow `AGENTRUN_PAGE_GUARD` independently.
