---
packages: @parcha/agentrun-computer
kind: fix
---
Orgo: a release whose DELETE Orgo answers 5xx now sends the DELETE again, up to five tries in all, as it already did for a 409 (waking). When five computers were deleted at once, Orgo answered 500 "Failed to delete computer" to 8 of 14 DELETEs and left each of those computers running. They held the workspace's memory until Orgo's one-hour backstop, so the next create was refused 403. A DELETE is idempotent, and a later one deleted each of them. A refusal (4xx) is still never sent again.
