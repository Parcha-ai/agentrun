---
packages: @parcha/agentrun-serve
kind: fix
---
A server start no longer rebuilds the listing of every failed run when the server's secrets and key environment are the same as at the last start that rebuilt them. On a store with many failed runs, each start (a crash loop's too) used to build every failed run's view again, each one a read on the store's connection pool. The server keeps an HMAC of what those listings read, under its seal key, in the `run_listing_keys` setting. A server with no seal key rebuilds at every start as before, and saving a key still rebuilds at once.
