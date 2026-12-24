---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
A page of `GET /runs` or `GET /agents/{id}/runs` spends about 5 seconds at most building runs again, instead of building every run on it before it answers. This happens after a server secret changed, and on a page of long runs it could take longer than a client waits. The page then holds the runs it has, which can be fewer than `limit`, and its `next_cursor` goes on at the first run left out. Read on until `next_cursor` is null. The server also stops building runs for a client that has left. The console and `agentrun race show` read on over such pages, so their counts and lists stay whole.
