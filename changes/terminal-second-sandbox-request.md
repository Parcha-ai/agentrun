---
packages: @parcha/agentrun-serve
kind: fix
---
A terminal that needs a second sandbox in one claim gets one under a request id of its own (`claimRequestId` threads the claim's sandbox count `again` into later sandboxes while keeping the first sandbox's request id and all labels unchanged), so providers that refuse creating a new sandbox under a released request id serve it.
