#!/usr/bin/env bash
# npm publish "$@" (the release's uploads, each with --provenance), tried again when Sigstore did not sign it. npm signs the
# provenance before it uploads anything: Fulcio's signing certificate, then the entry in Rekor's transparency log, and the upload
# carries the bundle. So a publish that ends with one of those errors left nothing on npm, and trying it again is the same publish.
# beta.589's packages but serve were refused at 11:39Z on 2026-12-11 with "npm error code TLOG_CREATE_ENTRY_ERROR" (Rekor answered
# 500), while the merge queue's attest-build-provenance jobs met the same 500 between 11:32Z and 11:40Z. Any other failure ends it at
# once with npm's exit status. NPM_PUBLISH_TRIES tries (4 unless set), waiting NPM_PUBLISH_RETRY_SECONDS (30 unless set) times the
# try number between them: 30, 60 and 90 s, 3 minutes at most. Every try's output is printed, in order.
set -uo pipefail
tries="${NPM_PUBLISH_TRIES:-4}"
seconds="${NPM_PUBLISH_RETRY_SECONDS:-30}"
[[ "$tries" =~ ^[1-9][0-9]*$ && "$seconds" =~ ^[0-9]+$ ]] || { echo "NPM_PUBLISH_TRIES is a count from 1 and NPM_PUBLISH_RETRY_SECONDS a number of seconds, not '$tries' and '$seconds'" >&2; exit 2; }
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
for ((try = 1; ; try++)); do
  status=0
  npm publish "$@" > "$out" 2>&1 || status=$?
  cat "$out"
  [ "$status" -ne 0 ] || exit 0
  grep -qE '^npm error code (TLOG_CREATE_ENTRY_ERROR|CA_CREATE_SIGNING_CERTIFICATE_ERROR|TSA_CREATE_TIMESTAMP_ERROR)$' "$out" || exit "$status"
  [ "$try" -lt "$tries" ] || { echo "::warning::Sigstore did not sign the provenance of $1 in $tries tries; npm has none of it." ; exit "$status"; }
  echo "Sigstore did not sign the provenance of $1 (try $try of $tries), so npm has none of it: trying again in $((try * seconds)) s."
  sleep "$((try * seconds))"
done
