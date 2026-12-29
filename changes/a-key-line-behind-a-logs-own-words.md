---
packages: @parcha/agentrun
kind: fix
---
The connector's redaction reads a private key's lines behind a log's own words too (`web-1  | `, a time, a level), as the server's does.
