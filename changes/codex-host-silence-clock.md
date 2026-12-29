---
packages: repo
kind: ci
---
The Codex code-mode host tests that waited out the adapter's one-minute host-silence bound now move a clock the adapter's new `clock` option takes (for tests; the real clock by default), so each takes seconds instead of over a minute. The bound, its timing and its words are unchanged. The tests that wait on Codex's own timeouts, which the adapter's clock does not reach, still wait them out.
