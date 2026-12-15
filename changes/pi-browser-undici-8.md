---
packages: @parcha/pi-browser
kind: fix
---
Fixes a crash on the fetch path. pi-browser now uses undici 8, the one copy the workspace already uses, in place of undici 6. undici 6's HTTP/1 client could throw from a socket listener while reading a reply, outside any request's error path, and the process exited. undici 8's client handles that case itself. What `publicFetch`, `publicDownload`, `publicHead` and `publicUpload` answer is unchanged, and a reply is still held back on the wire while its reader is behind.
