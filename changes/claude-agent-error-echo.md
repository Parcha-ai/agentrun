---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-kernel
kind: fix
---
A Claude Code run whose CLI refused its input itself, before sending any request (its own "Prompt is too long"), no longer journals that error as the model's answer. The CLI states the error as an answer first and then ends the turn with a result in the same words. The adapter now drops that exact echo, and keeps anything the model really said before it. Only an exact match goes; a near match or other text stays. The run used to show a model message with no request booked behind it, so its cost read unknown and the reason appeared twice. It now spends $0, known, and the reason appears once, as the run's error. The faux test harness gains a `refuseLocally` action for a turn its harness refuses before any request.
