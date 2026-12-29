---
packages: @parcha/agentrun-serve
kind: fix
---
On opencode, a run that fails because its conversation's summary came cut or empty no longer promises that the next message sums it up again: a failed run takes no message.
