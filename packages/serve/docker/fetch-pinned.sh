#!/bin/sh
# Every file the image's build downloads from another server, each pinned by sha256 (Dockerfile): one bad answer from such
# a server, a dropped connection, an error or a complete answer with other bytes, would otherwise stop the whole image,
# though the same address gives the right file a minute later. So a failed fetch and a wrong sum are both tried again, five
# tries in all with a growing pause, a limit on each try. A file with another sum is deleted, never kept or used. It goes
# over https alone, after a redirect too. There is no switch that skips the check.
#   fetch-pinned.sh <https address> <file> <sha256>
set -u
usage="usage: fetch-pinned.sh <https address> <file> <sha256: 64 lowercase hex digits>"
[ $# -eq 3 ] || { echo "$usage" >&2; exit 2; }
url=$1 file=$2 want=$3
case $want in *[!0-9a-f]*) echo "$usage" >&2; exit 2 ;; esac
[ "${#want}" -eq 64 ] || { echo "$usage" >&2; exit 2; }

tries=5 try=1 pause=5
while :; do
  rm -f -- "$file" || exit 1
  got=none size=0 status=0
  curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 30 --max-time 300 -o "$file" "$url" || status=$?
  if [ -f "$file" ]; then
    got=$(sha256sum < "$file") got=${got%% *}
    size=$(($(wc -c < "$file")))
  fi
  # Only a fetch that ended well and gave the pinned bytes keeps its file.
  [ "$status" -eq 0 ] && [ "$got" = "$want" ] && exit 0
  rm -f -- "$file"
  said="$url (try $try of $tries, curl exit $status): sha256 wanted $want, got $got, $size bytes"
  [ "$try" -lt "$tries" ] || break
  echo "fetch-pinned: $said; trying again in ${pause}s" >&2
  sleep "$pause"
  try=$((try + 1)) pause=$((pause * 2))
done
echo "fetch-pinned: failed: $said" >&2
exit 1
