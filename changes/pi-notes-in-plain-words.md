---
packages: @parcha/agentrun
kind: fix
---
`agentrun pi` draws pi's own notes on a tool call as plain words. After a stop, a call that was cut now reads "Tool bash was aborted"; before, the terminal showed the tags the model reads around it (`<harness>`, `[error]`).
