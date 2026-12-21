---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
`web_search` results now get the page check that `web_fetch` pages get, under the same `AGENTRUN_PAGE_GUARD` switch and threshold. Each result's title and snippet, and any prose the provider wrote, is asked about. In `gate`, a result with instructions addressed to an AI reader, or one the check could not score, keeps its URL and carries the withheld line in place of its title and snippet. In `shadow` (the default) delivery is unchanged and does not wait, and the server logs `page_guard` with `tool=web_search`. Each result is one more Jev request.
