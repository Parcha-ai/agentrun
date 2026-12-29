---
packages: @parcha/agentrun-harness-acp
kind: fix
---
The last copy of a stopped conversation is kept: a stopped turn that does not end in time still writes it, and a session with no copy of its last message is not loaded; a new one starts, told the conversation so far.
