---
packages: @parcha/pi-browser, @parcha/agentrun-serve
kind: feature
---
web_fetch's direct fetch, web_save and a media tool's read of its input now send `User-Agent: AgentRun/<serve's version> (+https://github.com/Parcha-ai/agentrun)` on every hop, a redirect's included, where they sent `pi-browser`. A site's operator sees who fetched and where to read about it, and a robots.txt can name the `AgentRun` token. `publicFetch` and `publicDownload` take a `userAgent` option; without one they still send `pi-browser`.
