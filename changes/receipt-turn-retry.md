---
packages: @parcha/agentrun-serve
kind: fix
---
A paid request can proceed after a fal turn was saved twice because the first write lost its reply. A conflicting cost or an unconfirmed receipt still blocks further paid work.
