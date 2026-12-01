---
packages: repo
kind: ci
---
A GitHub release's notes now open with the Breaking entries of every package changelog's section for the version. Each entry is the top-level bullet of a package's **Breaking:** list, without its nested bullets or fragment markers, led by the packages it breaks, each linked to its `CHANGELOG.md` at the tag. An entry the root `CHANGELOG.md` section already holds (the same fragment marker, or the same words) stays only there, and a fragment that breaks several packages is one entry. A version with no package Breaking entries gets the notes it got before. The publish job's `release-changelog` artifact now keeps `packages/*/CHANGELOG.md` beside `CHANGELOG.md`, and `scripts/release-notes.mjs` reads them with `--changelog-root <folder>`.
