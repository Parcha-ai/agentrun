---
packages: repo
kind: ci
---
CI and release jobs on GitHub-hosted runners pull Docker Hub images through mirror.gcr.io. Anonymous pulls from docker.io had started failing ("429 Too Many Requests: too many failed login attempts", "unauthorized"), and beta.956's server image never reached ghcr. The release's BuildKit builders start from mirror.gcr.io's copy of their pinned image and read the Dockerfiles' `FROM` lines through the mirror. CI's computer-docker, server-image, deploy-compose and image-custody jobs and the daily image build set the daemon's mirror (the daily build inline, as it checks out a release that may predate the script). Digest-pinned images resolve to the same content; self-hosted runners and builds outside CI still pull from docker.io.
