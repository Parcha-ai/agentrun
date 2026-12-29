---
packages: @parcha/agentrun-serve
kind: feature
---
The server sends a ping after admitting a thermometer connection. The example bridge waits for that signal before reporting readings and stops an in-flight upload if the connection closes. A reading may already have arrived. Check the trigger history before restarting the stream.
