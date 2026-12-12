---
packages: @parcha/agentrun-web, @parcha/agentrun-serve, @parcha/pi-browser
kind: feature
---
Serve marks fetched pages, browser reads and snapshots as untrusted content. With Jev available, the default shadow mode sends each page's URL and up to 16,000 characters to the judge, warns on likely instructions to an AI reader and logs what it would withhold. Set `AGENTRUN_PAGE_GUARD=gate` to withhold at or above `AGENTRUN_PAGE_GUARD_THRESHOLD` (default 0.75), or `off` to skip the check. An unavailable or timed-out judge leaves the page readable and logs the failure. Successful `webFetchText` JSON gains `untrusted_start` and `untrusted_end` fields. A withheld page returns a single line with the URL.
