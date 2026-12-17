---
packages: @parcha/agentrun-serve
kind: feature
---
Serve can resolve additional Archil accounts by region. Set a key such as `ARCHIL_API_KEY_AWS_US_EAST_1` on the server
and its runners. Each region has its own endpoints and uses the server's pinned exec image. Operations that need an
unconfigured region fail without trying the default account. The existing Archil settings and `ARCHIL_API_KEY` still
select the default account.
