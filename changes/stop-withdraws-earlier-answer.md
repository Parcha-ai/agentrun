---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
When you or the team stop a turn at an open question, the stop withdraws an answer you sent before it that the run has yet to take. A host stop leaves the answer for the next turn. A message sent while no question was open still runs as the next turn. The run's page lists withdrawn messages under "Messages not taken". You can read your words there and in `refused_messages[].content` to send them again. If any answer gave something from your device, or the run's words are withheld, the message shows only its reason, ID and time.
