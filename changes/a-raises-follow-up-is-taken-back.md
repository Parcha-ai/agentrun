---
packages: @parcha/agentrun-serve
kind: fix
---
When a message is sent ahead of a raise that does not cover its turn, the run pauses again and its runner lets it go. The next raise answers the message once.
