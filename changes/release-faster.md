---
packages: repo
kind: ci
---
A release takes less waiting. Merging a release pull request now tags the merge commit and dispatches Publish verified beta at it (`release-tag.yml`), once the gate's version and gated-cut checks pass on that commit; a check that fails tags nothing, and the release is tagged by hand as before.
- The release gate reads `ci.yml`'s merge queue run of the tagged commit, which finished before `main` reached the commit, so the release does not wait for the push run on `main`. The queue run counts only when `main` contains the commit; the push run decides when the queue run is missing, unfinished or not on `main`.
- A new `prepare` job builds, checks and packs the archives with no approval and no token. `publish` asks for the npm-release approval while `prepare` builds, then waits for it and publishes what it packed.
- The package layers before the launcher go out back to back. The launcher waits for every release package under it, directly or through another, before it is published.
