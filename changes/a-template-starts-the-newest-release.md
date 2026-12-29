---
packages: @parcha/agentrun-serve
kind: fix
---
The Coolify, Dokploy, Fly.io and Northflank templates start the newest release (`:beta`). They named the version on main, which is an old one. To stay on one release, put its tag (`:v<version>`) in the file. The Coolify and Dokploy templates pull the image at every deploy.
- `deploy/compose.yaml`'s runners start again after Docker itself restarts (`restart: unless-stopped`).
