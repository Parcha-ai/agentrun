---
packages: repo
kind: ci
---
A push to `main` that carries a change fragment cuts the next beta itself, with no release pull request. The release commit holds only the version bump and the changelog fold, on the `main` commit the merge queue tested. It reads its versions from the newest release tag. The release gate holds that commit to its parent.
