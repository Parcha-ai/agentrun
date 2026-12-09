---
packages: @parcha/agentrun-kernel
kind: fix
---
The model proxy's peer check no longer refuses a pin's child whose exec is still closing its descriptors. Linux clears a word of close-on-exec marks before it closes those descriptors one by one (`do_close_on_exec`). A child read in that window shows its copy of the socket as not close-on-exec, and the check took that copy for one that survives the exec. A copy of a child in the middle of its exec now also counts as close-on-exec when the pin holds the socket close-on-exec at the same number (`midExec`'s `pinned`). A refused child's checks name that read (`pinCloseOnExec`).
