---
packages: @parcha/agentrun-serve
kind: fix
---
Webhook and Slack subscribers now hear when a running agent needs an answer or browser help even if its summary is blank or out of date. Answered questions and expired handovers stay quiet. If the server cannot read a wait, it tries again on a later poll.
