---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` now draws web search calls with their query, written files with their lines, fetched pages with their size and status, truncated non-native tool lines with `…`, and `ok: false` tool answers as errors under the call.
