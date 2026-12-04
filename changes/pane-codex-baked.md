---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (a Codex pane): the server's Docker image carries the pinned Codex a pane runs, at `/opt/agentrun-codex`, outside the tree `image-check.sh` reads. It is laid at build time by the pane's own script, its platform package checked against the pinned integrity before it is unpacked (`scripts/bake-pane-codex.mjs`). A pane's start on a server from this image fetches no Codex on the server; before, the first start after each deploy of a hosted server fetched it (11 s measured). The build argument `AGENTRUN_BAKE_PANE_CODEX=0` leaves it out, and a pane fetches it on first use as before. The image grows by the size of one platform package of Codex.
