---
packages: @parcha/agentrun-serve
kind: fix
---
The runner's redactor and the server's held list now hold the credentials a URL writes into itself, from every variable whose value holds one (`AGENTRUN_STORE_URL`, a model upstream's, a `*_BASE_URL`'s, an `*_ENDPOINT`'s): the password of its userinfo, as written and decoded, each query parameter whose name says it is a credential, and a user with no password beside it when it is 16 characters or more (a DSN's key). A user beside a password, and anything shorter than 8 characters, is not held, so a short one never stops a runner's claims.
A Mode 2 claim's Archil account key and its run's mount credential now join the claim's redactor as they are opened and minted, before any computer is handed the credential, on the runner's claim and on the runner that serves a run's own process.
A server that more than one caller reaches (a public address, an address past loopback, no owner, more than one API token, a Postgres store) now refuses to start while a secret on its launcher's list is shorter than 8 characters, in words naming the variable and never its value. One owner's own server on loopback starts as before.
