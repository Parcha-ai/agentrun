---
packages: @parcha/agentrun-computer
kind: fix
---
A Maritime computer now boots the box snapshot `agentrun-box-<recipe hash>-<build hash>` of the key's account, which `prepareImage()` finds in its snapshots or builds once on Maritime's `base` (minutes, the first time), and starts `agentrun-dial` as root with `sudo -n /usr/local/sbin/agentrun-maritime-dial`, the one command the snapshot lets Maritime's data-plane user run as root: Maritime refuses an OCI reference (`404 snapshot_not_found`), so every create from the box image's public tag failed, and `check()` now refuses one in words.
