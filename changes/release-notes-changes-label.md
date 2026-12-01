---
packages: repo
kind: ci
---
When a GitHub release's notes open with the packages' Breaking entries, the root `CHANGELOG.md` section that follows them now gets a **Changes:** label if it starts with bare bullets, so its entries no longer read as more breaking changes. A section that starts with its own label (the fold's **Breaking:**) is left as it is, and a release with no package Breaking entries gets the same notes as before.
