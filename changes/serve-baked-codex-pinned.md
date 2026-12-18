---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL (a Codex pane): a server running the Docker image now runs the pinned Codex the image carries under `/opt/agentrun-codex` instead of fetching its own copy with npm. The image lays that copy with the pane's own script, which unpacks into `<version>/pinned/`, but the script looked for a baked copy only under `<version>/package/`, so it never found it and fetched every time. It now checks `pinned/` first, then `package/`, where the E2B template lays its copy.
