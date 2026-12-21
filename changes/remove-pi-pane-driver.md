---
packages: @parcha/agentrun-serve
kind: fix
---
The runner no longer carries the retired pi pane's driver: its `pi --mode rpc` launcher and relay, its extension's session commands, the bridge's output-file route, and the masks for pi's RPC lines and dialogs. Nothing reached them once the pi pane kind was removed. A regular pi run is unchanged.
