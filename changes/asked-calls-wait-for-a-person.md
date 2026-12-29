---
packages: @parcha/agentrun-serve
kind: fix
---
A question already asked waits for a person. When a call waits for your approval, a change of its tool's permission to allow in **Settings → Tools** still lets it run, and no longer does so when a script makes the change with a token or a key (`PUT /v2/settings/tools`). Such a save decides new calls, as before.
- A script that relied on a save to release waiting calls must now leave them to a person: they answer the call where it waits, or set the tool to ask, save, and set it to allow again in **Settings → Tools**.
- The server keeps who last changed each tool's permission. A value saved before this version, or saved again unchanged, doesn't release a waiting call.
