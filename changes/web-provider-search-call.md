---
packages: @parcha/agentrun-web
kind: breaking
---
A provider's search takes one call (`SearchCall`) in place of five positional arguments, and every provider's search now stops at the call's deadline. What a custom provider changes:
- `search(ask, deadline, signal, bounds, client)` becomes `search({ ask, deadline, signal, bounds, client })`. `signal`, `bounds` and `client` are still optional. `SearchCall` is the new type.
- A search should end when `deadline` ends. It carries the caller's stop, so a provider needs no other signal.
- A `NativeSearch` function is handed the call's deadline as its `signal`, where before it got the caller's signal. It should stop when that signal ends.

What changes in behavior:
- Keyed Exa and keyed Firecrawl searches now end at the call's deadline: 60 s by default (`bounds.searchMs`), where before they ran up to their own 120 s.
- Parallel's search and a native search end at the same deadline. A deadline that runs out first is a `TIMEOUT` failure, and a caller's stop is `STOPPED`, as before.
