---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A deploy that changes the version no longer replaces a run's kept sandbox on a hosted provider, or ends the programs running in it. A Docker sandbox is still replaced, as before.
- The server records, with each sandbox it keeps, the daemon version it put there, and a later version takes the sandbox back expecting exactly that one.
- `attach` and `connect` take `daemonVersion` for this. Without it they expect the provider's own version, as before.
- A sandbox is still refused and replaced when it reports another version than the recorded one, when its protocol or groups don't match, or when the new server calls other daemon methods.
- A sandbox kept by a server without this change has no recorded version, so the first upgrade to it still replaces it.
