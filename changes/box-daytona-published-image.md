---
packages: @parcha/agentrun-computer
kind: fix
---
`box/build-daytona.py` makes the box snapshot `agentrun-box-<recipe hash>` from the published `ghcr.io/parcha-ai/agentrun-box:<recipe hash>` (its linux/amd64 digest) instead of building `box/Dockerfile`, and refuses when that image is not published. A deploy that registers the snapshot from the published image reuses one of the same name only when it holds that image, so a snapshot built from the Dockerfile stopped it. `--from-dockerfile` builds from the Dockerfile as before, for a recipe no release publishes or a target that cannot pull from ghcr.io. `--documents` and `--gpu` are unchanged.
