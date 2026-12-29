---
packages: @parcha/agentrun
kind: fix
---
`agentrun codex` stays usable when the run's session is away for longer than Codex's own 120 seconds of reconnecting, as when another runner takes the run over. It keeps the terminal's connection, says it is reconnecting, dials the session until it is back, and lets Codex reconnect with its draft. A message sent meanwhile is refused and put back in the box. A run that ended, or an attach the server refuses, closes the terminal and says why.
