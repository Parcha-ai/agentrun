// Ending what a computer's programs left running, from inside it, over exec.run: the daemon lists the programs it started,
// never what one that has ended left behind (process.start's `orphans: "keep"`).

/** Ends what runs under any guard of the daemon's but this script's own, and exits 0 once nothing is left: each program is
 *  a guard's child, and what it leaves running stays that guard's (daemon/internal/execrun/guard.go). It exits 1 where
 *  something is left after 3 s (a program gone while it was looked at may have started another, so it counts as left), and 2 where it finds no guard over itself, so it can tell none. */
export const END_LEFT = `
parent() { l=; read -r l 2>/dev/null <"/proc/$1/stat"; [ -n "$l" ] || return 1; l=\${l##*) }; s=\${l%% *}; l=\${l#* }; p=\${l%% *}; }
guard() { c=$(tr '\\0' ' ' 2>/dev/null <"/proc/$1/cmdline"); [ "$c" = "computerd guard " ]; }
over() { g=$1; while parent "$g" || { left=1; return 1; }; do [ "$p" -gt 0 ] || return 1; g=$p; case " $known " in *" $g "*) return 0;; esac; done; }
own=; at=$$
while parent "$at" && [ "$p" -gt 0 ]; do at=$p; if guard "$at"; then own=$at; break; fi; done
[ -n "$own" ] || exit 2
n=0
while [ "$n" -lt 30 ]; do
  known=$own; left=0
  for d in /proc/[0-9]*; do q=\${d#/proc/}; if [ "$q" != "$own" ] && guard "$q"; then known="$known $q"; fi; done
  for d in /proc/[0-9]*; do
    q=\${d#/proc/}
    if over "$q" && [ "$g" != "$own" ]; then
      parent "$q" || continue
      [ "$s" = Z ] && continue
      left=1; kill -9 "$q" 2>/dev/null
    fi
  done
  [ "$left" = 0 ] && exit 0
  n=$((n + 1)); sleep 0.1
done
exit 1`;
