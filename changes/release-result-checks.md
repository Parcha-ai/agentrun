---
packages: @parcha/agentrun-serve
kind: fix
---
Cancelled result checks release their host requests and relay slots on the next poll, so a stopped read no longer makes later reads wait for the host timeout. A full pool is logged as busy, and shadow startup warns when the MCP result judge is unavailable.
