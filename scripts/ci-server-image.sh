#!/usr/bin/env bash
# CI only: the server image (packages/serve/docker/Dockerfile) built once per run by ci.yml's server-image job and loaded by
# the jobs that run it (deploy-compose, image-custody), on Docker's classic image store (scripts/ci-docker-classic-store.sh).
#   scripts/ci-server-image.sh save <dir> <tag>   after `docker build -t <tag>`: <dir>/image.tar.zst and <dir>/image.env
#   scripts/ci-server-image.sh load <dir> <tag>   loads <dir>'s image and tags it <tag>
# image.env records the image's id and the tree it was built from. `load` refuses an image built from another tree, or one
# whose loaded id is not the one saved: a job runs only the image this run built from this checkout.
set -euo pipefail
usage() { echo "usage: scripts/ci-server-image.sh save|load <dir> <tag>" >&2; exit 2; }
[ $# -eq 3 ] || usage
command=$1 dir=$2 tag=$3
tree=$(git rev-parse 'HEAD^{tree}')
started=$(date +%s)
case $command in
  save)
    id=$(docker image inspect -f '{{.Id}}' "$tag")
    mkdir -p "$dir"
    # zstd's fastest level on every core: the layers are mostly compressed already, and the archive is read once a job.
    docker save "$tag" | zstd -q -T0 -1 -o "$dir/image.tar.zst"
    printf 'id=%s\ntree=%s\n' "$id" "$tree" >"$dir/image.env"
    echo "saved $tag ($id) from the tree $tree: $(du -m "$dir/image.tar.zst" | cut -f1) MB in $(($(date +%s) - started)) s"
    ;;
  load)
    saved_id=$(sed -n 's/^id=//p' "$dir/image.env")
    saved_tree=$(sed -n 's/^tree=//p' "$dir/image.env")
    if [ "$saved_tree" != "$tree" ]; then
      echo "the image was built from the tree $saved_tree, and this checkout is $tree" >&2
      exit 1
    fi
    loaded=$(zstd -q -dc "$dir/image.tar.zst" | docker load -q | sed -n 's/^Loaded image ID: //p; s/^Loaded image: //p' | sed -n '1p')
    id=$(docker image inspect -f '{{.Id}}' "$loaded")
    if [ "$id" != "$saved_id" ]; then
      echo "the loaded image is $id, and the server-image job saved $saved_id" >&2
      exit 1
    fi
    docker tag "$id" "$tag"
    echo "loaded $tag ($id) from the tree $tree in $(($(date +%s) - started)) s"
    ;;
  *) usage ;;
esac
