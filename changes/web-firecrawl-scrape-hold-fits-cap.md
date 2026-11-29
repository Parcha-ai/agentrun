---
packages: @parcha/agentrun-kernel, @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
A keyed Firecrawl web_fetch on a capped run is no longer refused just because Firecrawl's most for a scrape (10,000 PDF pages, $9.90) is more than the cap has left. When the whole most doesn't fit, the scrape is held at what the cap has left and sent with its PDF pages capped (`parsers` pdf `maxPages`) to what that hold buys, so Firecrawl can't parse or bill past it. It is refused, unsent and in the cap's words, only when what is left doesn't buy even one page. The charge is still the `creditsUsed` Firecrawl reports, never above the hold. A paid tool call's fee can now carry a `least` (`Fee.least`, `ToolCapRequest.least`, `ModelRequest.paid.least`), and a `Pay`'s `send` is told what the cap held.
