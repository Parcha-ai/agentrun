// Ending what a computer's programs left running, from inside it, over exec.run: the daemon lists the programs it started,
// never what one that has ended left behind (process.start's `orphans: "keep"`).

/** Ends what runs under any guard of the daemon's but this script's own, and exits 0 once nothing is left: each program is
 *  a guard's child, and what it leaves running stays that guard's (daemon/internal/execrun/guard.go). A program is ended with
 *  its process group, so one it is just starting goes with it, unless a guard, the daemon or this script is in that group.
 *  While something is left it looks again at once, for 3 s: a program may start itself again and end between two looks. It
 *  exits 1 where something is left after that (a program that ended while it was looked at may have started another, so it
 *  counts as left), and 2 where it finds no guard over itself, so it can tell none. */
export const END_LEFT = `
parent() { l=; read -r l 2>/dev/null <"/proc/$1/stat"; [ -n "$l" ] || return 1; l=\${l##*) }; s=\${l%% *}; l=\${l#* }; p=\${l%% *}; l=\${l#* }; r=\${l%% *}; }
guard() { c=$(tr '\\0' ' ' 2>/dev/null <"/proc/$1/cmdline"); [ "$c" = "computerd guard " ]; }
over() { g=$1; while parent "$g" || { left=1; return 1; }; do [ "$p" -gt 0 ] || return 1; g=$p; case " $known " in *" $g "*) return 0;; esac; done; }
own=; at=$$
while parent "$at" && [ "$p" -gt 0 ]; do at=$p; if guard "$at"; then own=$at; break; fi; done
[ -n "$own" ] || exit 2
clock() { read -r now _ </proc/uptime; now=\${now%.*}\${now#*.}; now=\${now#0}; now=\${now#0}; }
clock; until=$((now + 300))
while [ "$now" -lt "$until" ]; do
  known=$own; apart=" 0 1 "
  for d in /proc/[0-9]*; do q=\${d#/proc/}; if [ "$q" != "$own" ] && guard "$q"; then known="$known $q"; fi; done
  for q in $$ $known; do while parent "$q"; do apart="$apart$r "; q=$p; [ "$q" -gt 0 ] || break; done; done
  looks=0; left=1
  while [ "$left" = 1 ] && [ "$now" -lt "$until" ]; do
    left=0; looks=$((looks + 1))
    for d in /proc/[0-9]*; do
      q=\${d#/proc/}
      if over "$q" && [ "$g" != "$own" ]; then
        left=1
        if parent "$q"; then case "$apart" in *" $r "*) ;; *) kill -9 "-$r" 2>/dev/null;; esac; fi
        kill -9 "$q" 2>/dev/null
      fi
    done
    clock
  done
  [ "$left" = 0 ] && [ "$looks" = 1 ] && exit 0
done
exit 1`;
