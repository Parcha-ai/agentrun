#!/bin/sh
# The jail a pane's CLI runs in (runner/pane-jail.ts), proved inside the server's image: the shared jail test
# (packages/serve/test/pane-jail.test.mjs, which the image doesn't ship, so it is mounted read-only beside its dist) run
# as the server's user in a container of <image>. The test plays the runner, with a marker in its own environment and
# one in a file outside the pane, and a program in the jail tries to read both (by path, from its working folder, through
# the runner's /proc/<pid>/environ, cmdline and root, from its own environment): neither may reach it, so neither can
# reach a model request the CLI makes. It also checks that the jail's environment is the driver's allowlist alone and
# that the jail sees its own processes alone.
#
# The container is tried under Docker's settings from the strictest to the loosest, each a step looser than the one before:
#   stock      Docker's defaults (its seccomp profile, its AppArmor profile, its masked /proc paths);
#   seccomp    the same with seccomp unconfined (Docker's profile refuses unshare(CLONE_NEWUSER) without CAP_SYS_ADMIN);
#   apparmor   and AppArmor unconfined (docker-default refuses mount, and bubblewrap mounts its root);
#   procfs     and /proc unmasked (a fresh procfs is refused where the container's /proc has paths mounted over).
# Under each, either the jail starts and the whole test passes, or every pane is refused with the jail's own code,
# pane_isolation_unavailable: a jail that starts and leaks, or a refusal by any other error, fails this check. The last
# must start. The first that starts is printed: it is the least a container needs (packages/serve/README.md, "Panes").
#   pane-jail-check.sh <image>
set -eu
image=${1:?usage: pane-jail-check.sh <image>}
here=$(cd "$(dirname "$0")" && pwd)
test_file="$here/../test/pane-jail.test.mjs"
[ -f "$test_file" ] || { echo "pane jail check: no $test_file" >&2; exit 1; }
in_image=/opt/agentrun/packages/serve/test/pane-jail.test.mjs

echo "host: kernel $(uname -r)"
for knob in kernel/unprivileged_userns_clone kernel/apparmor_restrict_unprivileged_userns user/max_user_namespaces; do
  echo "host: $knob=$(cat "/proc/sys/$knob" 2>/dev/null || echo absent)"
done

# A container of the image as the server's user (node), its entrypoint node, with the test mounted read-only.
in_container() {
  opts=$1
  shift
  # shellcheck disable=SC2086 # opts is a list of options, split on purpose
  docker run --rm -i --user node --entrypoint node -e AGENTRUN_TELEMETRY=0 -v "$test_file:$in_image:ro" $opts "$image" "$@"
}

# 0 when the jail starts, 10 when the pane is refused with the jail's code, 11 when anything else happens.
ready() {
  in_container "$1" --input-type=module - <<'EOF'
const { paneJailReady, PANE_JAIL_UNAVAILABLE } = await import("/opt/agentrun/packages/serve/dist/runner/pane-jail.js");
try {
  await paneJailReady();
  console.log("the jail starts");
  process.exit(0);
} catch (error) {
  console.log(`refused: ${error?.code}: ${error?.message}`);
  process.exit(error?.code === PANE_JAIL_UNAVAILABLE ? 10 : 11);
}
EOF
}

least=""
last=""
for step in stock seccomp apparmor procfs; do
  case $step in
    stock) opts="" ;;
    seccomp) opts="--security-opt seccomp=unconfined" ;;
    apparmor) opts="--security-opt seccomp=unconfined --security-opt apparmor=unconfined" ;;
    procfs) opts="--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined" ;;
  esac
  echo "== $step: docker run ${opts:-(defaults)}"
  set +e
  ready "$opts"
  said=$?
  set -e
  case $said in
    0) ;;
    10) echo "== $step: refused with pane_isolation_unavailable"; last=refused; continue ;;
    *) echo "pane jail check: under $step the readiness check ended $said, not a start or the jail's refusal" >&2; exit 1 ;;
  esac
  tap="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/pane-jail-$step.tap"
  set +e
  in_container "$opts" --test --test-reporter=tap "$in_image" >"$tap" 2>&1
  code=$?
  set -e
  cat "$tap"
  if [ "$code" -ne 0 ] || ! grep -q '^# fail 0$' "$tap" || ! grep -q '^# pass [1-9]' "$tap"; then
    echo "pane jail check: under $step the jail starts but its test fails (exit $code)" >&2
    exit 1
  fi
  echo "== $step: the jail starts and holds"
  [ -n "$least" ] || least=$step
  last=started
done
[ "$last" = started ] || { echo "pane jail check: the jail starts under none of Docker's settings tried" >&2; exit 1; }
echo "pane jail check: PASS; the least Docker settings the jail starts under: $least"
