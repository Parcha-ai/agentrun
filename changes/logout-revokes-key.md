---
packages: @parcha/agentrun
kind: fix
---
`agentrun logout` now revokes the key `agentrun login` kept, on the server it was kept for, before it removes the config file. Before, logout only removed the file, and the key went on opening the server until it expired. It sends `DELETE /caller` with the key when the server's capabilities offer that (`features.caller_revoke`), and prints `revoked` and `revoke` beside `removed`:
- `revoked`, or `already_invalid` for a key the server already refuses: exit 0.
- `not_offered`: the server offers no revoke, so the key was sent nowhere. logout says so, names the console to revoke it in, and exits 0.
- `refused` or `unreachable`: the key may still open the server. logout removes the file, says where to revoke the key, and exits 1.

A config file that is not a private file of yours never has its key sent, and an address that is not an http(s) URL is `unreachable`. If another `agentrun login` writes a new config while the revoke waits, logout leaves that file in place, says so, and exits 1. `logout --share` revokes nothing, as before.
