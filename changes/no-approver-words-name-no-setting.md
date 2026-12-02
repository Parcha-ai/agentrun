---
packages: @parcha/agentrun-serve
kind: fix
---
The refusal of a tool call that needs the owner's approval on a server where no one can give it (accounts off, the API-only profile, or a share host) now says `this server has no owner sign-in` instead of naming `AGENTRUN_ACCOUNTS=0`. The env var was wrong on an API-only server or a share host, whose accounts are off for another reason, and a caller of a hosted server cannot set it. The fix that is theirs is unchanged: set the tool to allow or deny in the agent's Tools.
