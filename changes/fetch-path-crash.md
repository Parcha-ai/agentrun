---
packages: @parcha/pi-browser
kind: fix
---
Fixes a crash on the fetch path. In some cases, undici's HTTP/1 client could throw from a socket listener while reading a reply, outside any request's error path, and the process exited. The hops of `publicFetch`, `publicDownload`, `publicHead` and `publicUpload` now read each reply without pausing undici's parser, which keeps them clear of that assertion. Their own readers still hold each body to its cap and cancel the rest, so what a read answers is unchanged.
