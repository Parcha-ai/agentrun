---
packages: repo
kind: ci
---
Release and CI image builds pull BuildKit and Docker Hub base images through `mirror.gcr.io` by the same digests, with `docker.io` as the fallback. Docker Hub was refusing the hosted runners' pulls, so the server image and chart weren't published.
