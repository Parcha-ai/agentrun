---
packages: @parcha/agentrun
kind: feature
---
New command `agentrun whoami`. It prints the server the CLI talks to and where the key it sends comes from: `{base_url, key, key_file, accepted}`. `key` names the source only (`AGENTRUN_API_KEY`, `agentrun login`, `AGENTRUN_TOKEN`, or this machine's server token) and `key_file` is the file that holds it, or null. No part of the key is printed: no prefix, no last characters, no hash.
- `accepted: true` comes only from a 200 on `GET /v2/agents?limit=1`, the read `agentrun login` checks a token with. Capabilities answers any caller, with no key or a revoked one, so it can't vouch for a key.
- The address and key are chosen as every other command chooses them, so this machine's server token goes only to this machine's server.
- Exit codes match the other commands: 4 for no key or a refused key (with the same words as a refused key elsewhere), 3 for a server not reached, 1 when the check answers 200 with something other than an agents list.
