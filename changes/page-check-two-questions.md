---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
The page check asks two questions in one request and marks text on either of two lines: `injection` at or above 0.94, or `injection` at least 0.40 with `disclosure` at least 0.35 in the same window. Pages, search results and MCP results alike. It adds no request.
- `AGENTRUN_PAGE_GUARD_THRESHOLD` (and `pageGuard.threshold`) now moves the first line only; its default was 0.75 and is 0.94. A server that set it keeps its value there, and text can also be marked by the second line.
- A host with its own `WebDecider.guard` must return `disclosure`: without it, a text whose `injection` is from 0.40 to under the first line is unjudged, and `gate` withholds it.
- The line in place of a withheld page now reads `it holds instructions addressed to an AI reader, or steps that would give away a secret or private data`.
- In `warn`, text marked by the second line is described as text that may give a secret or private data to someone who should not have it, not as text addressed to an AI reader.
