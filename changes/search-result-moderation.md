---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: feature
---
Web result moderation covers the selected search results under `AGENTRUN_WEB_RESULT_GUARD`. In gate mode a host refusal replaces the entire set. Invalid web and MCP result moderation settings fall back to shadow with a warning. Verdict logs include the surface, run, route and checked character count.
