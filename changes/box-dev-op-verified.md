---
packages: @parcha/agentrun-computer
kind: feature
---
The dev box image's `op` shim now checks more than the zip before it runs the 1Password CLI. `op` is still fetched from 1Password on a user's first call and is never redistributed in the image. The shim also checks the binary's own SHA-256 and verifies the zip's detached signature with gpgv, which the dev image now installs, against 1Password's code-signing key (fingerprint `3FEF 9748 469A DBE1 5DA7 CA80 AC2D 6274 2012 EA22`). It then caches the binary under `$HOME/.local/share/agentrun-op` with a stamp written only after those checks. Later calls run the cached binary while the stamp and its size match, and download and verify it again otherwise. A failed check removes the download and runs nothing. With no egress to `cache.agilebits.com`, `op` exits 1 with a plain message and doesn't retry.
