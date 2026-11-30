---
packages: @parcha/agentrun-web, @parcha/pi-browser, @parcha/agentrun-serve
kind: fix
---
A page web_fetch can't read whole now gives the agent its start and a way to the rest. A page whose body is over 5 MiB, fetched directly, used to answer `refused: the page is over 5 MiB` with no text at all; it now answers its first 5 MiB as the page's start, `cut_bytes` on every part, and the last part's line says the rest wasn't read. A page's text past the first 1,000,000 characters is still out of paging's reach, and every part that shows it now says so. An answer to an `objective` for such a page says its chunks are from the page's start alone. Of each, on a run granted `web_save`, the line tells the agent to save the page whole as a file with it and read that file. `publicFetch` takes `cut: true` for this; without it, and in `publicDownload` (web_save's), a body over the cap is refused as before. `webFetchText` takes the save tool's name as an optional third argument.
