---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: fix
---
The agy recipes now set `AGY_CLI_DISABLE_AUTO_UPDATE=true`. agy reads no other value: with `1`, its updater stayed on, and where it could reach Google's download host and write the binary's folder it replaced the pinned binary in place with a newer release. The pinned build's checksum is checked when the harness starts, so a replaced binary was refused at the next start rather than run.
