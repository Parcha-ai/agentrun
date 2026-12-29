---
packages: @parcha/agentrun-serve
kind: fix
---
A message that a paused run cannot use yet no longer wakes it again and again. This happened to a run paused at its cap, and to a run waiting on an approval whose harness takes no message before its turn ends. The run stays paused and reads `input_required` with what it waits for. It takes the message after the raise or the answer.
