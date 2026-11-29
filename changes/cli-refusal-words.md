---
packages: @parcha/agentrun
kind: fix
---
The CLI's refusals for a missing or refused key, and for a server it can't reach, now say what to do about that server. Exit codes are unchanged: 4 for the key, 3 for a server not reached.
- No key for a server that isn't this machine's: it says to sign in with `agentrun login --to <that server>` or set `AGENTRUN_API_KEY`, not only to set the variable.
- A 401 for a key the caller gave, from `AGENTRUN_API_KEY` or the config `login` wrote: after the server's answer, which is printed first and unchanged, one more line says the server at that address refused the key, that it is not valid there or was revoked or has expired, and to make a new one (set it in `AGENTRUN_API_KEY`, or sign in again with `agentrun login --to <that server>`). The key is never printed. A script that parses only stderr's first line still reads the server's JSON.
- A server that isn't this machine's, not reached: it names the address and the setting that gave it (`--base-url`, `AGENTRUN_BASE_URL` or the config's `base_url`), and what to change. It no longer tells the caller to start a server here with `npx @parcha/agentrun`.
