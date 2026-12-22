---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
`web_search` results now get the page check that `web_fetch` pages get, under the same `AGENTRUN_PAGE_GUARD` switch and threshold. Each result's web URL, title and snippet, and any prose the provider wrote, is asked about. In `gate`, a result with instructions addressed to an AI reader, or one the check could not score, shows only its URL's origin, with the withheld line in place of its title and snippet, and a URL that is not a web URL is cut to its scheme. In `shadow` (the default) delivery is unchanged and does not wait, and the server logs `page_guard` with `tool=web_search`. Each result is one more Jev request, from the same run allowance as search ranking, in `shadow` too. A result's published date is now written as `YYYY-MM-DD`, and left out where the provider's words name no day. A page check score that is missing or not a number now counts as unjudged, for fetched pages too.
