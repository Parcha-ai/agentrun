---
packages: repo
kind: ci
---
CI jobs on GitHub-hosted runners that pull or build Docker images (computer-docker, server-image, deploy-compose, image-custody) pull Docker Hub images through mirror.gcr.io. Anonymous pulls from docker.io had started failing every run with "429 Too Many Requests: too many failed login attempts" while fetching a token. Digest-pinned images resolve to the same content; self-hosted runners and builds outside CI still pull from docker.io.
