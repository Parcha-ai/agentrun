---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
Computer cleanup on a shared provider account skips computers marked for another server, even when both servers use the same run ID. Older computers without a server label remain eligible under the existing cleanup rules.
