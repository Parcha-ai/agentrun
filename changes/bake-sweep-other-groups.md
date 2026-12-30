---
packages: @parcha/agentrun-computer
kind: feature
---
A new option, `bake.sweepOtherGroups`, lets a bake's sweep of old baked images also reach other groups' images under the same prefix (`agentrun-seed-*` by default). Until now an image was swept only by a later bake of the same account, host and image, so a group that never baked again kept its images until someone deleted them by hand. On Daytona they filled the organization's snapshot quota. The option is `"off"` by default, which sweeps exactly as before. Other groups may belong to another deployment on the same vendor account, so the setting changes only through configuration:
- `"dry-run"` lists the whole prefix, reads each image's use, and says on `onNote` each image it would delete (its group, last use and whether that is a use or the making, days unused, sandboxes and pools). It deletes none of them.
- `"on"` deletes them.

Another group's image is taken only when the adapter read that no sandbox or warm pool runs from it, and it has a last use. Any of a group's builds may be a deployment's current one, so each is kept until it has gone 30 days unused (or `bake.sweepAfterMs`, if that is longer). At most 20 go per sweep, the longest unused first. On Daytona the use is read from `GET /sandbox` (every label and page; only destroyed sandboxes don't count) and `GET /warm-pools`. A read that fails, or a sandbox that names no snapshot, leaves every other group's image alone and is said on `onNote`. E2B reads no use, so it sweeps only its own group.
