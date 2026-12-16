#!/bin/sh
# CI only, on a GitHub-hosted runner, before an image is pulled or built: Docker's daemon pulls Docker Hub images through
# Google's public mirror of them, mirror.gcr.io, not docker.io. Anonymous pulls from docker.io first fetch a token, and
# from the runners' shared addresses that fetch can fail for every job at once ("429 Too Many Requests: too many failed
# login attempts for username or IP address"). The mirror serves the same content by the same digest, so a pinned
# `FROM image@sha256:...` gets the image it names; an image the mirror lacks is pulled from docker.io as before.
# dockerd's reference: the daemon.json field `registry-mirrors`, read for Docker Hub images only, by docker pull, by
# docker run and by docker build's FROM. The daemon's other settings are kept. Self-hosted runners and builds outside
# CI keep pulling from docker.io. Prints the mirrors after the restart, and fails unless the mirror is among them.
set -eu
f=/etc/docker/daemon.json
mirror=https://mirror.gcr.io
mirrors() { docker info -f '{{json .RegistryConfig.Mirrors}}'; }
echo "before: $(mirrors)"
{ sudo cat "$f" 2>/dev/null || echo '{}'; } |
  jq --arg m "$mirror" '.["registry-mirrors"] = ([$m] + ((.["registry-mirrors"] // []) - [$m]))' >"${RUNNER_TEMP:-/tmp}/daemon.json"
sudo install -m 0644 "${RUNNER_TEMP:-/tmp}/daemon.json" "$f"
sudo systemctl restart docker
after=$(mirrors)
echo "after: $after"
case $after in
  *"$mirror/"*|*"$mirror\""*) ;;
  *) echo "the daemon does not list $mirror after the restart" >&2; exit 1 ;;
esac
