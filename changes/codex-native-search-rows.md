---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
A Codex run's native web searches now show in its timeline and trace. Before, a search the model's provider ran inside a request (web_search picked `native`) left no row at all, so a run that searched looked as if it had not. Each search Codex reports now becomes a `web_search` call, shown as "Searched the web for …" with the query the model used (or the page it opened), and marked as run by the provider. Nothing runs on the host for it, the host's own web_search is never called, and billing is unchanged: the search is still booked with the request that ran it. A search that opened a page reads "Opened <page>", and one that looked for words on a page reads "Looked for "…" on <page>". A search whose row a stopped run never wrote gets it when the session opens again.
