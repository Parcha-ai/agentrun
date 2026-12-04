---
packages: @parcha/agentrun-web
kind: breaking
---
`Pages`, the page cache `webFetch` takes as its `pages` option, is now an exported class instead of a type alias for `Map<string, Promise<WebRead | WebUnread>>`. A caller who passed `new Map()` as `pages` now passes `new Pages()`. `webFetch` rejects anything else with a `TypeError` ("webFetch: pages must be a Pages (new Pages())"), and that includes a `Map`. A `Pages` offers `size`, `has(url)` and `keys()` (least recently used first), and no `get`, `set` or `delete`. Its bound (`PAGES_HELD` ended reads), the pages it gives, and every answer and receipt are unchanged. `createWeb` callers change nothing, and each Web keeps its own pages as before.

Fixed: each call now gets its own copy of a page's `links` array. Before, every answer for a page shared the cached read's array, so a caller that changed one answer's `links` changed what every later call for that page got. Calls that shared one read at the same time also got the same object when the read failed. `links` is the only array or object in a page answer, and the JSON is unchanged.
