---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: feature
---
A `web_search` answer now says how many results its `after` left out. The answer carries `dropped` beside `after`, and the text the model reads adds one line such as `3 results dropped by after=2026-12-11`. Each provider's turn on the receipt (`Try.dropped`) carries its own count, and the `web_receipt` log line shows it as `exa-keyless:empty(after_dropped:3)`. When no provider has results, the answer is the first provider the date emptied, where one was, so it says why it holds none. When another provider is held, the error names the count too. The line counts toward the answer's size bound. A template eval's web fake cuts its results at `n` before applying `after`, as a provider does, so its count matches a provider's. An answer the date dropped nothing from, or a search with no `after`, is unchanged.
