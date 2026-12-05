---
packages: repo
kind: ci
---
Two serve tests that end in a bare "test timed out" when they hang now say which wait hung.

- `runner-call-claim-lapse` bounds its wait for runner A's call at 20 s and each runner's close at 20 s, and names each one when it fails. The test's own timeout goes to 150 s, above the sum of those waits and the 59 s a close may take at most with this test's lease. A hang in the merge queue then fails as "not within 20000 ms: runner A's close (…)" instead of "test timed out after 60000ms".
- `adapter-pi-park-siblings` bounds each wait for the slow tool to start at 15 s, named. The two tests whose waits added up past their timeout go to 120 s.
- Each runner's close is called once and kept: when a bounded wait gives up on it, the after-hook awaits that same close before the stores are cleaned up.
- `within` has its own tests: the named failure past the bound, a value or error that comes first, and no timer left behind.
