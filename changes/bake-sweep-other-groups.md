---
packages: @parcha/agentrun-computer
kind: fix
---
A bake's sweep of old baked images now also deletes other groups' images under the same prefix (`agentrun-seed-*` by default), not only its own group's. Before, an image was swept only by a later bake of the same account, host and image, so a group that never baked again (an old image, a retired host) kept its images until someone deleted them by hand, and on Daytona they filled the organization's snapshot quota. Another group's image is deleted only when it was last used more than `bake.sweepAfterMs` ago (7 days by default), the adapter read that no sandbox runs from it, and its last use could be read. At most 20 such images go per sweep, the longest unused first. On Daytona the in-use read lists the organization's sandboxes (`GET /sandbox`, any label). If that listing fails, nothing is swept. Adapters that don't read use (E2B today) sweep only their own group, as before.
