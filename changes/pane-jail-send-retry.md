---
packages: @parcha/agentrun-serve
kind: fix
---
A pane under the jail's socket hold no longer leaves a `socket()` call waiting forever when a signal reaches the jail's thread while it sends the call's answer. `SECCOMP_IOCTL_NOTIF_SEND` takes the listener's lock interruptibly and can end with `EINTR` before anything was sent; the jail dropped that answer, and the CLI's call never returned. The jail now sends the answer again until the kernel takes it, for a made socket's descriptor and for a refused call alike, and an answer the kernel refuses for any other reason than the caller being gone is now written to the pane's log instead of being dropped silently.
