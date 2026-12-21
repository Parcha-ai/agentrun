---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
Tensorlake now supports Linux sandboxes from the project's registered images, defaulting to `tensorlake/ubuntu-minimal`.
Use `providerFor("tensorlake", { apiKey })` or configure `TENSORLAKE_API_KEY` on the server. The server image includes the required
OpenSSH client with certificate support. It pins the sandbox host key reported by the control plane and requests
a short-lived user certificate. The provider scopes cleanup to the originating server, run and start time.
