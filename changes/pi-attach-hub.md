---
packages: @parcha/agentrun-serve
kind: feature
---
The pi adapter has an attach point for terminal clients, off by default and turned on for no run yet: made with `attach`, a pi session serves `attach(client, door)` on the run's root conversation, as a claude-agent session does for the Claude Code terminal UI.
- A client is sent the conversation from the journal (its user, assistant and tool result messages, the latest 4 MiB of them whole), then each commit as pi's own events: a run's start and end, each message once its entry is committed, each tool call's start with its arguments and its result, and the messages waiting for the turn. A message from the console, the API or a trigger shows as a client's own does. pi's own price of a request and a provider's signatures are left out.
- A client's `prompt`, `steer` and `follow_up` go to the run's door as text, one after another; its `abort` is the door's stop, which also stops a turn it sent before the stop that the door takes after it. An empty message, an image, and every other command, is refused in words to that client alone.
- A client that joins while messages wait for the turn is sent them after its history. If entries the watch skipped cannot be read back, every client is told the conversation could not be read.
