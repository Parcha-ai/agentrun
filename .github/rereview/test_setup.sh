#!/bin/bash
# plays setup.sh against a made-up GitHub; nothing leaves this machine
cd "$(dirname "$0")" || exit 1; T=$(mktemp -d -p "${TMPDIR:-/tmp}"); mkdir "$T/b"; cat > "$T/b/gh" <<'E'
#!/bin/bash
echo "gh $*" >> "$LOG"
case "$*" in *permissions.admin*) echo "${ADMIN:-true}";; *contents/*) [ -z "$NOFILES" ];; "api user"*) echo 58787;; *index*) :;; *join*) echo "${POL:-main}";; *--input*) cat >/dev/null;; "secret set"*) cat >/dev/null;; "secret delete"*) [ -z "$NODELETE" ];;
"workflow run"*) [ -n "$NOSTART" ] || touch "$LOG.s";; *"runs?per_page"*) [ -e "$LOG.s" ] && echo 9 || echo 8;; *"-X POST"*) touch "$LOG.a";; *pending*) [ -n "$NOASK" ] || echo 77;; *"runs/9"*) [ -e "$LOG.a" ] && echo "${END:-success}";; esac
E
printf '#!/bin/bash\n' > "$T/b/sleep"; chmod +x "$T/b/"*; printf 'PRIVATE KEY' > "$T/k.pem"; export LOG=$T/log; bad=0
play() { # name, wanted "secrets set / setup key deleted / last REREVIEW_ON / exit", keys typed
  rm -f "$LOG.s" "$LOG.a"; : > "$LOG"; O=$(printf "$3" | PATH=$T/b:$PATH timeout 30 bash setup.sh 1 "$T/k.pem" 2>&1); X=$?
  G="$(grep -c 'secret set' "$LOG")/$(grep -c 'secret delete' "$LOG")/$(grep -o 'REREVIEW_ON.*' "$LOG" | tail -1 | grep -oE '(on|off)$')/$X"; [ "$G" = "$2" ] && echo "OK $1" || { echo "BAD $1: $G, wanted $2"; bad=1; }; [ -z "$4" ] || grep -q "$4" <<<"$O" || { echo "BAD $1: not said: $4"; bad=1; }; grep -qE 'kkk|rrr|sss' <<<"$O$(cat "$LOG")" && { echo "BAD $1: a key is shown"; bad=1; }; }
K='rrr\nkkk\nsss\n'
play "all, on" 4/1/on/0 "${K}yes\non\n" "is ON"; play "all, left off" 4/1/off/0 "${K}yes\nno\n" "is OFF"
play "not approved" 4/1/off/1 "${K}no\n" "set-up key is deleted"; NOSTART=1 play "did not start" 4/1/off/1 "${K}yes\n" "set-up key is deleted"; NOASK=1 play "never asked" 4/1/off/1 "${K}yes\n" "set-up key is deleted"
play "input ends" 4/1/off/1 "${K}" "set-up key is deleted"; END=failure play "set-up red" 4/1/off/1 "${K}yes\non\n" "ended with 'failure'"; NODELETE=1 play "cannot delete" 4/1/off/1 "${K}yes\non\n" "ATTENTION"
NOFILES=1 play "not on main" 0/0//1 "$K" "Nothing changed"; ADMIN=false play "no admin" 0/0//1 "$K" "Nothing changed"; play "same key" 0/0//1 'rrr\nrrr\nsss\n' "Nothing changed"; POL=main,x play "open environment" 0/0//1 "$K" "open to more than main"
rm -rf "${T:?}"; exit $bad
