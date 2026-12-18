#!/bin/sh
# The image's command, run by tini once the launcher has moved the secrets onto its pipe (the Dockerfile's ENTRYPOINT).
#
#   start.sh server-and-runner OPTION...   the server with OPTION... and --no-runner, and one runner beside it as a
#                                          process of its own on the same data directory (the image's default)
#   start.sh [COMMAND] [ARG...]            agentrun-serve with these arguments, one process, as given: server options
#                                          alone are a server with its runner in its own process, `runner --data D` a
#                                          runner, `reset-password --data D` the password's reset
#
# Why two processes: a runner in the server's process shares the server's store handle, and its journal writes queue the
# API's reads behind them. Apart, each has its own.
#
# server-and-runner needs --data D and --port N among the options. The runner takes the server's --data, its --faux and
# --faux-browser, its --drain-timeout, its --max-runs (as --loops) and each --harness-module. With --no-runner among them
# the server starts alone. The runner never sets the store up and refuses one the server has not, so it starts once the
# server answers GET /v2/health on its
# --port (on loopback when --listen is 0.0.0.0, ::, or not given; else at the --listen address); a server that has not
# answered in 300 s ends the container.
#
# A runner, beside the server or as `runner --data D`, starts from the runner's own bundle, dist/runner-bundle/bin.js
# (scripts/bundle-runner.mjs: the runner and a run's process with their dependencies, about half the memory per run), with
# the same arguments, lines and exit codes as `agentrun-serve runner`, and starts each run's process from the same bundle.
# AGENTRUN_RUNNER_BUNDLE=0 starts it as `agentrun-serve runner` (dist/cli.js) instead, as does a package with no bundle.
#
# One process ending ends the other: the script then exits non-zero (that process's exit code, or 1 if it was 0). A
# SIGTERM or SIGINT goes to both as SIGTERM, each drains as it does on its own, and the script exits once both have
# ended: 0 when both exited 0, else the server's code, else the runner's. Both write to this script's stdout and stderr.
#
# The secrets: the launcher hands this script one pipe (AGENTRUN_SECRETS_FD, AGENTRUN_SECRETS_LEN bytes). It reads them
# into its own memory, closes the launcher's pipe, and hands each process the same bytes over a pipe of its own, as the
# launcher does: a pipe with no name (an empty here-document's, its write end opened through this shell's own
# /proc/self/fd), written by a fork of this shell (its builtin printf into base64, which node turns back into bytes), so
# no secret is ever in an environment or a command line. It keeps them for the runner's start, as the server keeps them
# for its life. The runner is handed them less the server's own (AGENTRUN_TOKEN, AGENTRUN_TOKENS, AGENTRUN_API_KEY),
# which no runner reads: the seal key, the store's URL and the provider keys.
#
# No program but node and this sh holds a secret, or a pipe that carries one: the secrets are read, kept, sorted and
# written by node (docker/secrets-hand.mjs) and by this shell's builtins and forks, and every other program it runs (id,
# stat, sleep) runs through bare, with no descriptor above stderr. In the image only node, sh and tini are root's and
# 0711; another process of this user can open /proc/<pid>/fd/N of any other program while it runs
# (docker/dumpable-check.mjs), and /proc/self/fd/N of this sh is its own alone.
set -u
# Start with this script's own variables unset: a variable the caller's environment holds stays exported under its name,
# so whatever this script puts in one of the same name would go into the environment of every process it starts.
unset alone arg browser cli code data drain faux fd hand_secrets health held here host len listen loops module name \
  outcome own pad peers pid port runner runner_bin runner_code runner_held runner_len runner_pid runner_v8 server \
  server_code server_pid server_sub stopping tries value waiter want what
# And the runner's peers, which only this script names (start_runner): one the caller's environment held would reach
# the server, and the runner when this script names none.
unset AGENTRUN_HOST_PEERS

case $0 in */*) here=${0%/*}/.. ;; *) here=.. ;; esac
hand_secrets=$here/docker/secrets-hand.mjs
cli=$here/dist/cli.js
runner_bin=$here/dist/runner-bundle/bin.js
{ [ "${AGENTRUN_RUNNER_BUNDLE-}" != 0 ] && [ -f "$runner_bin" ]; } || runner_bin=
say() { printf 'agentrun-serve: %s\n' "$*" >&2; }
# PROGRAM [ARG...]: a program but node or sh, run with no descriptor above stderr, so with no pipe that carries a secret
# or this script's events.
bare() { "$@" 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-; }
# The runner's node starts with its young generation capped at 4 MiB a semi-space, as each run's process is
# (src/runner/run-child-host.ts RUN_SEMI_SPACE_MIB): V8 sizes it from the heap limit (32 MiB a semi-space on a 2 GB pod)
# and keeps it, mostly empty, between collections, about 57 MiB of a busy runner's private memory. A flag on node's
# command line, never NODE_OPTIONS, which the runner would hand on to every run's environment and harness CLI.
runner_v8=--max-semi-space-size=4

# `runner ...`: the runner alone, its young generation capped, from its bundle (or `agentrun-serve runner` without one).
# Any other command: that command alone. Both with the launcher's pipe and its length handed on as they came.
if [ "${1-}" = runner ]; then
  [ -z "$runner_bin" ] || { shift; exec node "$runner_v8" "$runner_bin" "$@"; }
  exec node "$runner_v8" "$cli" "$@"
fi
[ "${1-}" = server-and-runner ] || exec node "$cli" "$@"
shift

data= port= listen= faux= browser= loops= drain= alone=
want=
for arg in "$@"; do
  if [ -n "$want" ]; then
    eval "$want=\$arg"
    want=
    continue
  fi
  case $arg in
    --data) want=data ;;
    --data=*) data=${arg#*=} ;;
    --port) want=port ;;
    --port=*) port=${arg#*=} ;;
    --listen) want=listen ;;
    --listen=*) listen=${arg#*=} ;;
    --faux) want=faux ;;
    --faux=*) faux=${arg#*=} ;;
    --faux-browser) want=browser ;;
    --faux-browser=*) browser=${arg#*=} ;;
    --max-runs) want=loops ;;
    --max-runs=*) loops=${arg#*=} ;;
    --drain-timeout) want=drain ;;
    --drain-timeout=*) drain=${arg#*=} ;;
    --no-runner) alone=1 ;;
  esac
done
# A data directory this user can't write (a volume the host mounted as root's, say) stops here, in one line, before
# either process starts: the store, the runs' folders and the installed harnesses are all written there. One not made
# yet is left to the server, which makes it.
if [ -n "$data" ] && [ -d "$data" ] && { [ ! -w "$data" ] || [ ! -x "$data" ]; }; then
  # id and stat say whose it is, with the launcher's pipe closed first.
  case ${AGENTRUN_SECRETS_FD-} in [0-9]) eval "exec $AGENTRUN_SECRETS_FD<&-" ;; esac
  say "$data is not writable by uid $(bare id -u), the user this runs as: it is owned by uid $(bare stat -c %u "$data") with mode $(bare stat -c %a "$data"); give it to uid $(bare id -u) (chown $(bare id -u) $data) or mount one that is"
  exit 1
fi
[ -z "$alone" ] || exec node "$cli" "$@"
if [ -z "$data" ]; then
  say "server-and-runner needs --data DIR: the runner opens the server's store there"
  exit 2
fi
case $port in
  '' | 0 | *[!0-9]*)
    say "server-and-runner needs --port N (not 0): the runner starts once the server answers there"
    exit 2
    ;;
esac
own=127.0.0.1 # key-gate: loopback-rule the loopback of the container the server runs in
# Listening on every address (none named, or a wildcard), the server answers on its own loopback.
case $listen in
  '' | 0.0.0.0 | :: | '[::]') host=$own ;;
  *:*) host="[$listen]" ;;
  *) host=$listen ;;
esac
health="http://$host:$port/v2/health"

# The launcher's secrets, into this shell's memory (base64, as a variable holds no NUL), and its pipe closed: node
# reads them, and says how many bytes came short.
len=
if [ -n "${AGENTRUN_SECRETS_FD-}" ]; then
  fd=$AGENTRUN_SECRETS_FD
  len=${AGENTRUN_SECRETS_LEN:-0}
  case $fd in [0-9]) ;; *) say "AGENTRUN_SECRETS_FD is a descriptor from 0 to 9, not $fd"; exit 2 ;; esac
  case $len in '' | *[!0-9]*) say "AGENTRUN_SECRETS_LEN is a byte count, not $len"; exit 2 ;; esac
  eval "held=\$(node \"\$hand_secrets\" read \"\$len\" <&$fd)" || exit 1
  eval "exec $fd<&-"
fi
# The runner's: every NAME=VALUE but the server's own, each still ending in its NUL. On a pipe, never a command line.
runner_held=${held-} runner_len=$len
if [ -n "$len" ]; then
  runner_held=$(printf '%s' "$held" | node "$hand_secrets" drop AGENTRUN_TOKEN AGENTRUN_TOKENS AGENTRUN_API_KEY) || exit 1
  # Its bytes, from its base64: three for every four characters, less one for each = at its end.
  case $runner_held in *==) pad=2 ;; *=) pad=1 ;; *) pad=0 ;; esac
  runner_len=$((${#runner_held} / 4 * 3 - pad))
fi
unset AGENTRUN_SECRETS_FD AGENTRUN_SECRETS_LEN

# What each process tells this script, one line each on a pipe of its own: `started NAME PID`, `ended NAME CODE`, and
# the health wait's `healthy` or `unhealthy`. Read on 8, written on 9; it has no name (pipe below). No program but this
# sh holds it, so no other process of this user can write a line into it.
# READ WRITE: a pipe with no name, its read end on fd READ and its write end on fd WRITE. sh has no pipe(2) of its own
# but a here-document's: an empty one is a pipe whose write end is closed, and the other end is opened again through
# this shell's own /proc/self/fd/READ, which no other process may open (this sh is non-dumpable in the image).
pipe() {
  eval "exec $1<<EOF
EOF"
  [ -p "/proc/self/fd/$1" ] || { say "this sh made its here-document no pipe, so it has no pipe without a name to hand the secrets on"; exit 1; }
  eval "exec $2>/proc/self/fd/$1"
}
pipe 8 9

# Starts "$@" in the background, with the secrets on fd 3 over a pipe of its own when the launcher handed any: $! is it.
hand() {
  if [ -z "$len" ] || [ "$len" -eq 0 ]; then
    "$@" 8<&- 9>&- &
    return 0
  fi
  pipe 5 4
  # The writer: forked twice, so tini reaps it; it holds no read end and none of this script's stdio. Once the process
  # has read every byte it ends; if the process ends first, its next write fails and it ends. node turns the base64 back
  # into bytes: no readable program holds the pipe.
  ( (printf '%s' "$held" | node "$hand_secrets" write >&4) & ) 5<&- 8<&- 9>&- </dev/null >/dev/null 2>&1
  exec 4>&-
  AGENTRUN_SECRETS_FD=3 AGENTRUN_SECRETS_LEN=$len "$@" 3<&5 5<&- 8<&- 9>&- &
  exec 5<&-
}

# NAME COMMAND...: starts COMMAND and says its pid, then its exit code once it ends (run in a subshell of its own).
watch() {
  name=$1
  shift
  hand "$@"
  pid=$!
  echo "started $name $pid" >&9
  code=0
  wait "$pid" || code=$?
  echo "ended $name $code" >&9
}

# OPTION...: the server's options. The runner takes each --harness-module among them, in order: a run of the owner's own
# harness is run by the runner, which loads its module there.
start_runner() {
  module=
  for arg do
    shift
    if [ -n "$module" ]; then
      set -- "$@" --harness-module "$arg"
      module=
      continue
    fi
    case $arg in
      --harness-module) module=1 ;;
      --harness-module=*) set -- "$@" --harness-module "${arg#*=}" ;;
    esac
  done
  [ -z "$browser" ] || set -- --faux-browser "$browser" "$@"
  [ -z "$faux" ] || set -- --faux "$faux" "$@"
  [ -z "$loops" ] || set -- --loops "$loops" "$@"
  [ -z "$drain" ] || set -- --drain-timeout "$drain" "$@"
  if [ -n "$runner_bin" ]; then
    set -- "$runner_bin" --data "$data" "$@"
  else
    set -- "$cli" runner --data "$data" "$@"
  fi
  # The processes started beside the runner, named for its model proxy's peer check (runner/host-peers.ts): the server
  # and the subshell that started it. Both are non-dumpable here, and neither is a parent of the runner's. Pids only;
  # the runner pins each by its start time and takes them only if each started before it, in a branch this script
  # started. None until the server's pid is known.
  peers=
  [ -z "$server_sub" ] || [ -z "$server_pid" ] || peers="$server_sub $server_pid"
  (
    held=$runner_held len=$runner_len
    [ -z "$peers" ] || export AGENTRUN_HOST_PEERS="$peers"
    watch runner node "$runner_v8" "$@"
  ) &
  runner=starting
}

server=starting server_pid= server_code=0
runner=waiting runner_pid= runner_code=0
outcome= stopping= waiter=

# Every process still running gets SIGTERM (a second signal sends it again: the server's stop then ends at once).
stop() {
  stopping=1
  [ -z "$server_pid" ] || [ "$server" != running ] || kill -TERM "$server_pid" 2>/dev/null
  [ -z "$runner_pid" ] || [ "$runner" != running ] || kill -TERM "$runner_pid" 2>/dev/null
  if [ "$runner" = waiting ]; then
    runner=none
    [ -z "$waiter" ] || kill "$waiter" 2>/dev/null
  fi
  return 0
}
trap stop TERM INT

# A process that ended while the other ran: the other stops, and the script exits non-zero.
ended_alone() {
  [ -z "$stopping" ] || return 0
  say "the $1 exited $2, so the container stops"
  outcome=$2
  [ "$outcome" -ne 0 ] || outcome=1
  stop
}

(watch server node "$cli" "$@" --no-runner) &
server_sub=$!
(
  tries=0
  until node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$health" </dev/null >/dev/null 2>&1 8<&- 9>&-; do
    tries=$((tries + 1))
    if [ "$tries" -ge 300 ]; then
      echo unhealthy >&9
      exit 0
    fi
    bare sleep 1
  done
  echo healthy >&9
) &
waiter=$!

while [ "$server" != ended ] || { [ "$runner" != ended ] && [ "$runner" != none ]; }; do
  # A signal cuts the read short: its trap has run, and the loop reads again.
  read -r what name value <&8 || continue
  case $what in
    started)
      if [ "$name" = server ]; then server=running server_pid=$value; else runner=running runner_pid=$value; fi
      # A stop asked before this process's pid was known reaches it now.
      [ -z "$stopping" ] || kill -TERM "$value" 2>/dev/null
      ;;
    ended)
      if [ "$name" = server ]; then server=ended server_code=$value; else runner=ended runner_code=$value; fi
      ended_alone "$name" "$value"
      ;;
    healthy)
      [ -n "$stopping" ] || [ "$runner" != waiting ] || start_runner "$@"
      ;;
    unhealthy)
      [ -n "$stopping" ] || { say "the server did not answer $health within 300 s, so the container stops"; outcome=1; runner=none; stop; }
      ;;
  esac
done

if [ -z "$outcome" ]; then
  outcome=$server_code
  [ "$outcome" -ne 0 ] || outcome=$runner_code
fi
exit "$outcome"
