---
packages: @parcha/agentrun
kind: feature
---
Upgrade note: Reconnect with the updated connector. If your CLI uses an environment key, add it by name, for example `agentrun connect --allow-remote-commands --pass-env OPENAI_API_KEY`. Repeat `--pass-env` for other required settings. Remote turns start with a small, documented environment. Saved CLI logins remain available, and the connector stores only the extra variable names locally.
