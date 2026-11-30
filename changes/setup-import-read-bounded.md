---
packages: @parcha/agentrun-serve
kind: fix
---
The console's setup page no longer hangs on a read of the session import offer that never answers. Setup still waits for a read already out when the password is sent, so that read can't reach the server after the owner is set. After 2 seconds without an answer the read is now cancelled, along with its retries, and the password is sent. If the server refuses the setup, the cancelled read leaves the offer as it was, and the page keeps reading it.
