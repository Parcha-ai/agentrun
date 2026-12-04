---
packages: @parcha/agentrun-web
kind: breaking
---
`Pages`, the page cache `webFetch` takes as its `pages` option, is now an exported class instead of a type alias for `Map<string, Promise<WebRead | WebUnread>>`. A caller who passed `new Map()` as `pages` now passes `new Pages()`. `webFetch` rejects anything else with a `TypeError` ("webFetch: pages must be a Pages (new Pages())"), and that includes a `Map`. A `Pages` offers `size`, `has(url)` and `keys()` (least recently used first), and no `get`, `set` or `delete`. Its bound (`PAGES_HELD` ended reads), the pages it gives, and every answer and receipt are unchanged. `createWeb` callers change nothing, and each Web keeps its own pages as before.
