---
packages: @parcha/agentrun-serve
kind: fix
---
Archil serverless shell commands that require network denial now fail if Archil refuses the policy. An explicit `AGENTRUN_BOX_ALLOW` host list excludes computers that only support an open network, including on resume. Use a provider that enforces the list or runs offline.
