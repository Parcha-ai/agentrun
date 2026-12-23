---
packages: @parcha/agentrun-serve
kind: fix
---
**A run on a Claude login its host supplies is handed no model key.** Its process was handed the server's Anthropic key, and the key of a gateway saved in Settings, though it never uses either. It is now handed neither, as a run on a ChatGPT login already was.
- A login token refused while its renewal was already being asked for no longer ends the turn when the host gives the same token again with a later end. The host is asked once more, told which token was refused, and the run goes on with the new one.
