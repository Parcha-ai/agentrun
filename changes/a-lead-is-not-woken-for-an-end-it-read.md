---
packages: @parcha/agentrun-serve
kind: fix
---
A lead is not woken for the end of a worker that it has already read. When the `team` tool's `list` or `read` showed it that the worker had ended, and that turn then ended whole, the end takes no further turn of the lead, and other news for the same wake comes without it. An end that only `list` showed is told all the same where no worker is open and nothing else is to be told. Where that is in doubt (the turn failed, was stopped or was taken up by another claim, or the worker has gone on since), the end is told as before.
