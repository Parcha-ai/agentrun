---
packages: repo
kind: ci
---
The disk stand-in used by the serve tests no longer fails when a file disappears while it copies a folder. Git's background maintenance could remove its own lock file between the listing and the read, which failed the checkout-shutdown test now and then. A file that is gone counts as not there; any other read error still fails.
