#!/usr/bin/env bash
# helm push "$@" (the release's chart to ghcr), tried again when the registry could not find the manifest the push had just
# uploaded. helm uploads the chart's blobs and its manifest, then tags that manifest with the chart's version; beta.1063's push
# (run 50374471719, 21:24:38Z on 2026-12-18) uploaded the manifest and failed the tag with 'failed to perform "Tag" on destination:
# sha256:...: not found', which left the chart on ghcr under no version. A retry pushes the same .tgz, so the same digest: it
# uploads nothing new and tags it. (Re-running the job packages the chart again under a new digest: beta.1063's re-run tagged
# sha256:bc17e0dc5bae and left the first manifest untagged.) Any other failure ends it at once with helm's exit status. HELM_PUSH_TRIES tries (4 unless
# set), waiting HELM_PUSH_RETRY_SECONDS (15 unless set) times the try number between them: 15, 30 and 45 s. Every try's output is
# printed, in order.
set -uo pipefail
tries="${HELM_PUSH_TRIES:-4}"
seconds="${HELM_PUSH_RETRY_SECONDS:-15}"
[[ "$tries" =~ ^[1-9][0-9]*$ && "$seconds" =~ ^[0-9]+$ ]] || { echo "HELM_PUSH_TRIES is a count from 1 and HELM_PUSH_RETRY_SECONDS a number of seconds, not '$tries' and '$seconds'" >&2; exit 2; }
# Base 10 even with a leading zero: bash arithmetic reads 08 as a bad octal number and 010 as 8.
seconds=$((10#$seconds))
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
for ((try = 1; ; try++)); do
  status=0
  helm push "$@" > "$out" 2>&1 || status=$?
  cat "$out"
  [ "$status" -ne 0 ] || exit 0
  grep -qE '^Error: failed to perform "Tag" on destination: [^ ]+: not found$' "$out" || exit "$status"
  [ "$try" -lt "$tries" ] || { echo "::warning::ghcr did not find the manifest helm pushed for $1 in $tries tries, so the chart has no version tag."; exit "$status"; }
  echo "ghcr did not find the manifest helm pushed for $1 (try $try of $tries): trying again in $((try * seconds)) s."
  sleep "$((try * seconds))"
done
