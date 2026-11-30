---
packages: @parcha/agentrun-computer
kind: fix
---
A Maritime computer now boots the box snapshot `agentrun-box-<recipe hash>` of the key's account, which `prepareImage()` finds in its snapshots or builds once on Maritime's `base` (minutes, the first time), and starts `agentrun-dial` as root through `sudo -n`: Maritime refuses an OCI reference (`404 snapshot_not_found`), so every create from the box image's public tag failed, and `check()` now refuses one in words.
