---
packages: @parcha/agentrun-computer
kind: fix
---
`process.start` now times out if its guard gives no answer within 30 seconds. The daemon ends that guard and its descendants before returning the error.
