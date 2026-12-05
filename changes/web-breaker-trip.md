---
packages: @parcha/agentrun-web
kind: breaking
---
A search breaker is tripped by a limit alone, and the name `held` now means one thing: why a fetch reader is not asked (`Reader.held()`, a typed failure). What a caller changes:
- `breaker.held()` becomes `breaker.heldWords()`. It returns web_search's words for a call the breaker holds, as a string (`"search is unavailable …"` or `"search is busy; try again in N s …"`), where before it returned them as `{ error }`. Open, it returns `undefined`, as before.
- `Breaker` has a new required member, `trip(limit, failure?)`: a limit met with no search answer (a failed read's, or a hold known when the Web is made) holds the breaker as a search meeting it would. A failure whose `covers` is `"key"` also trips the provider's key breaker. A breaker a caller makes for `SearchOptions.breakers` must add it; one from `searchBreaker()` or `breakers()` has it.
- `readerOf` and a Web's `holds` now call `trip`. A breaker's `read` is only ever handed a provider's search answer, never a made-up one.

What changes in behavior:
- A Parallel or keyless Exa search that the call's deadline ends (`bounds.searchMs`) now says "Parallel's search did not answer before the search's time ran out" (Exa's likewise), still code `TIMEOUT`. "did not answer within 60 s" is said only when the provider's own 60 s bound ends it.
