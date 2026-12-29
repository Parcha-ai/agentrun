---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
A private key's lines are redacted when the text around them does not hold its BEGIN line: a command's last lines, a file read from its middle, a key kept as one line. The connector also redacts a named value (`"token": "..."`) in JSON that is itself inside a JSON string, and the JSON around it still reads.
