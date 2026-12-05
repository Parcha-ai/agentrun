---
packages: @parcha/agentrun-kernel
kind: feature
---
The model proxy's peer check no longer holds a request up while it reads /proc. Logged only (the default), a request is sent on at once, and its answer's head and stream reach the client at once; only the answer's end (its last bytes and its close) waits for the verdict, so a client that exits as soon as it has its answer is still there to be named in the check's line. Enforced, the check runs while the body is read and read by the policy, and its verdict is awaited before the provider's credential is read: a request it refuses still reads no credential and sends nothing, not even its token count, and its client is told only that it is not the session's.
