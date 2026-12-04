---
packages: @parcha/agentrun-web
kind: breaking
---
`Pages`, the page cache `webFetch` takes as `pages`, is now a class instead of a `Map`: make one with `new Pages()` and pass it to each call that should share pages. `webFetch` refuses anything else as its `pages` with a `TypeError`, a `Map` included. A `Pages` holds each page as being read or read, with the least recently used first, and offers `size`, `has(url)` and `keys()`. Its bound, `PAGES_HELD` ended reads, and everything a page read from it says are unchanged. Each Web keeps its own pages as before, and `createWeb` callers change nothing.
