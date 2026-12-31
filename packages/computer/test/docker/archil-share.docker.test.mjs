// Two mountpoints in one isolated container backed by one tmpfs disk. Stand in
// for FUSE's filesystem type and client, leaving access checks to the kernel.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const live = process.env.AGENTRUN_COMPUTER_LIVE_DOCKER === "1";
test("shared Archil disk protections and independent releases on Linux", { skip: !live && "needs the Docker live tests" }, () => {
	const helper = readFileSync(new URL("../../box/agentrun-archil", import.meta.url), "utf8").replaceAll("fuse.archil", "tmpfs");
	const input = `set -eu
mkdir -p /opt/agentrun /opt/archil-shared/usr/bin /work /disk
cp /bin/true /opt/agentrun/computerd
groupadd -g 2510 agentrun-tool
useradd -u 2510 -g 2510 -d /work -M agentrun-tool
find / -xdev -type f -perm -4000 -exec chmod u-s {} +
mkdir -m 0555 /workspace /second
cat > /helper <<'HELPER'
${helper}
HELPER
sed 's|^MP=/workspace$|MP=/second|' /helper > /helper2
cat > /opt/archil-shared/client <<'CLIENT'
#!/bin/sh
set -eu
[ "$ARCHIL_AUTO_UPGRADE" = false ]
case "$1" in
  --version) echo 'Archil Client: v1.2.0-1797639690' ;;
  mount) [ -n "$ARCHIL_MOUNT_TOKEN" ] && mount --bind /disk "$3" ;;
  sync) sync "$2" ;;
  unmount) umount "$2" ;;
  *) exit 1 ;;
esac
CLIENT
chmod 755 /opt/archil-shared/client
cp /opt/archil-shared/client /opt/archil-shared/usr/bin/archil
disk=dsk-0000000000000001
mount -t tmpfs -o nosuid,nodev,mode=0755 "$disk" /disk
mkdir -p /disk/.private /disk/agents/a2 /disk/agents/a3
chown 2510:2510 /disk/agents/a2
chown 1999:1999 /disk/agents/a3
echo private > /disk/.private/file
cp /usr/bin/id /disk/owner
chmod 4755 /disk/owner
mknod -m 666 /disk/device c 1 3
share() { printf '%s\\n' example-only-for-tests | sh "$1" share "$disk" aws-east "$2" hidden=.private hidden=empty readOnly=desk; }
tool() { setpriv --reuid=2510 --regid=2510 --clear-groups -- "$@"; }
denied() { if "$@" 2>/dev/null; then echo "unexpected success: $*" >&2; exit 1; fi; }
share /helper agents/a1
[ "$(stat -c %u /workspace/repos)" = 0 ]
[ "$(stat -c %u /workspace/agents/a3)" = 1999 ]
share /helper2 agents/a2
tool sh -c 'cd /workspace/agents/a1; echo second > ../a2/message'
[ "$(tool cat /second/agents/a2/message)" = second ]
echo mirror > /disk/repos/mirror
echo note > /disk/desk/note
[ "$(tool cat /workspace/repos/mirror)" = mirror ]
[ "$(tool cat /workspace/desk/note)" = note ]
for d in /workspace /workspace/agents; do
  denied tool mkdir "$d/forbidden"
  mkdir "/disk\${d#/workspace}/old"
  denied tool mv "$d/old" "$d/renamed"
  denied tool rmdir "$d/old"
done
for d in repos desk .private empty; do
  denied touch "/workspace/$d/new"
  denied tool touch "/workspace/$d/new"
  denied tool mv "/workspace/$d" "/workspace/moved"
  denied tool umount "/workspace/$d"
  denied tool mount --bind /tmp "/workspace/$d"
done
for d in .private empty; do
  [ -z "$(ls -A "/workspace/$d")" ]
  denied tool ls "/workspace/$d"
done
[ "$(tool /workspace/owner -u)" = 2510 ]
denied tool cat /workspace/device
sh /helper2 checkin
[ -z "$(ls -A /second)" ]
denied tool touch /second/lost
[ "$(tool cat /workspace/agents/a2/message)" = second ]
sh /helper checkin
[ -z "$(ls -A /workspace)" ]
`;
	// Docker's default AppArmor profile refuses every mount, SYS_ADMIN or not.
	const ran = spawnSync("docker", ["run", "-i", "--rm", "--network", "none", "--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined", "python:3.12-slim", "sh"], { input, encoding: "utf8", timeout: 60000 });
	assert.equal(ran.status, 0, ran.stdout + ran.stderr);
});
