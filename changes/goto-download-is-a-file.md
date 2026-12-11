---
packages: @parcha/pi-browser
kind: fix
---
A `run` goto that Chrome answers as a download (`Page.navigate`'s `isDownload`) now fails as the typed `not_content` failure, with `retryable: false` and `next: other_source`, naming the URL and `web_fetch`. This covers a PDF in headless Chrome, which downloads it instead of showing it in a viewer. Before, it was a generic `code_error` ("Navigation failed: net::ERR_ABORTED") marked retryable, and an agent sent the same goto again. The page stays where it was. A `net::ERR_ABORTED` that is not a download keeps its own words and `code_error`. This applies to the raw-CDP driver of an agent's browser computer (Browserbase, Kernel, Local Chrome).
