// The root helper a box on another machine mounts its run's work folder with (box/agentrun-archil), run here as this
// user against a copy whose three fixed paths (the archil client, the mountpoint and the mount table) are a recording
// stand-in's and a scratch directory's: no archil, no sudo and no root. It checks every argument itself, whoever calls,
// and runs nothing but the client, with fixed arguments; the token comes on fd 0 and reaches the client's environment
// alone.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SHARED_CLIENT_OPTIONS } from "./fake-archil.mjs";

/** A fresh scratch directory, removed when the test ends. */
async function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "computer-archil-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const HELPER = fileURLToPath(new URL("../box/agentrun-archil", import.meta.url));
const DISK = "dsk-00000000000baf76";
const REGION = "aws-us-east-1";
const FOLDER = "agents/a1/runs/r1/work";
const TOKEN = "tok-archil-helper-test-0123456789abcdef";
/** The box's /proc as the image mounts it: no user sees another's processes. */
const PROC = "proc /proc proc rw,nosuid,nodev,noexec,relatime,hidepid=invisible 0 0\n";

/** A copy of the helper over a scratch box: its archil a stand-in that records each call's arguments, whether the token
 *  was in its environment, and every process's arguments as `ps` shows them while it runs. The helper's root is this
 *  user (ROOT_UID), unless `root` is false: then root is another uid, and this user is not it. Its computerd is a
 *  stand-in that records its arguments and what came on its stdin; the walk that holds computerd to root's alone stops at
 *  the scratch directory (HELD_TOP), since the directories above it are no box's. */
async function box(t, { root = true } = {}) {
  const dir = realpathSync(await scratch(t));
  chmodSync(dir, 0o755);
  const opt = join(dir, "opt");
  mkdirSync(opt, { mode: 0o755 });
  const computerd = join(opt, "computerd");
  writeFileSync(computerd, `#!/bin/sh\n{ printf 'computerd %s\\n' "$*"; printf 'stdin %s\\n' "$(wc -c | tr -d ' ')"; } >> '${join(dir, "calls")}'\n[ ! -e '${join(dir, "computerd-fails")}' ] || exit 1\n`);
  chmodSync(computerd, 0o755);
  const mp = join(dir, "workspace");
  mkdirSync(mp);
  const mounts = join(dir, "mounts");
  writeFileSync(mounts, PROC);
  const calls = join(dir, "calls");
  const archil = join(dir, "archil");
  // A mount shows the disk's tree at the mountpoint: a box given a `tree` script runs it once mounted.
  const tree = join(dir, "archil-tree");
  writeFileSync(archil, `#!/bin/sh\n{ printf 'argv %s\\n' "$*"; [ "\${ARCHIL_MOUNT_TOKEN-}" = '${TOKEN}' ] && echo 'env token'; ps -eo args | awk 'index($0, ENVIRON["ARCHIL_MOUNT_TOKEN"]) { n++ } END { print "ps " n + 0 }'; } >> '${calls}'\n[ ! -e '${join(dir, "archil-fails")}' ] || { echo 'archil: mount failed' >&2; exit 1; }\n[ ! -e '${tree}' ] || sh '${tree}'\n`);
  chmodSync(archil, 0o755);
  // The computer's chown: it records its arguments, and whether the token reached its environment (it must not).
  const chown = join(dir, "chown");
  writeFileSync(chown, `#!/bin/sh\n{ printf 'chown %s\\n' "$*"; [ -z "\${ARCHIL_MOUNT_TOKEN-}" ] || echo 'chown env token'; } >> '${calls}'\n[ ! -e '${join(dir, "chown-fails")}' ] || exit 1\n`);
  chmodSync(chown, 0o755);
  // The box's `mount`: it records each call; it remounts /proc with hidepid (in the mount table) only in a box made
  // `remountable`, as root with CAP_SYS_ADMIN can, and refuses as a box without it does.
  const remounts = join(dir, "remounts");
  const remountable = join(dir, "remountable");
  const mount = join(dir, "mount");
  writeFileSync(mount, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${remounts}'\n[ -e '${remountable}' ] || { echo 'mount: /proc: permission denied.' >&2; exit 32; }\n[ "$*" = '-o remount,hidepid=2 /proc' ] || exit 1\nsed -i 's#^proc /proc proc \\([^ ]*\\) #proc /proc proc \\1,hidepid=invisible #' '${mounts}'\n`);
  chmodSync(mount, 0o755);
  // The computer's nft: it records its arguments and the ruleset it was given on stdin, line by line.
  const nft = join(dir, "nft");
  writeFileSync(nft, `#!/bin/sh\n{ printf 'nft %s\\n' "$*"; sed 's/^/rule /'; } >> '${calls}'\n[ ! -e '${join(dir, "nft-fails")}' ] || exit 1\n`);
  chmodSync(nft, 0o755);
  const source = readFileSync(HELPER, "utf8");
  const fixed = { NFT: ["/usr/sbin/nft", nft], ARCHIL: ["/usr/bin/archil", archil], MP: ["/workspace", mp], MOUNTS: ["/proc/self/mounts", mounts], MOUNT: ["/usr/bin/mount", mount], CHOWN: ["/usr/bin/chown", chown], TOOL: ["agentrun-tool", userInfo().username], TOOL_UID: ["2510", String(process.getuid() + 1)], ROOT_UID: ["0", String(root ? process.getuid() : process.getuid() + 1)], COMPUTERD: ["/opt/agentrun/computerd", computerd], HELD_TOP: ["/", dir], SOCK: ["/run/agentrun-archil/archil.sock", join(dir, "run", "archil.sock")] };
  let copy = source;
  for (const [name, [shipped, here]] of Object.entries(fixed)) {
    assert.ok(source.includes(`\n${name}=${shipped}\n`), `the helper fixes ${name}=${shipped}`);
    copy = copy.replace(`\n${name}=${shipped}\n`, `\n${name}=${here}\n`);
  }
  const helper = join(dir, "agentrun-archil");
  writeFileSync(helper, copy);
  chmodSync(helper, 0o755);
  const run = (args, stdin = `${TOKEN}\n`) => {
    const ran = spawnSync(helper, args, { input: stdin, encoding: "utf8", env: { PATH: process.env.PATH } });
    return { status: ran.status, stderr: ran.stderr, calls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [] };
  };
  return { dir, mp, mounts, run, computerd, fail: (what) => writeFileSync(join(dir, `${what}-fails`), ""), tree: (script) => writeFileSync(tree, script), sock: join(dir, "run", "archil.sock"), remounts: () => (existsSync(remounts) ? readFileSync(remounts, "utf8").split("\n").filter(Boolean) : []), remountable: () => writeFileSync(remountable, ""), mounted: (folder = FOLDER) => writeFileSync(mounts, `${PROC}${DISK}:/${folder}[${REGION}] ${mp} fuse.archil rw 0 0\n`) };
}

/**
 * The chown a mount ends with: every path of the mounted tree not the tool user's (here: TOOL_UID is another uid, so all
 * of them; an empty mount is its top alone) given to the tool user, links themselves (-h), in no token's company.
 */
const chowned = (b) => `chown -h ${userInfo().username}:${userInfo().username} ${b.mp}`;

test("mount and revoke give the whole mounted tree to the tool user, as root, never following a link out of it", async (t) => {
  // The Daytona live run: files and folders the disk's object API made read uid 0, 644 and 755, so the tools could not
  // write them. Outside writes are refused while a computer holds the folder, so every such file is there at the mount.
  for (const verb of ["mount", "revoke"]) {
    const b = await box(t);
    const outside = join(b.dir, "outside");
    writeFileSync(outside, "not the run's\n");
    b.tree(`mkdir -p '${b.mp}/dir' && echo a > '${b.mp}/file' && echo b > '${b.mp}/dir/inner' && ln -s '${outside}' '${b.mp}/link'\n`);
    const ran = b.run([verb, DISK, REGION, FOLDER]);
    assert.equal(ran.status, 0, ran.stderr);
    const chowns = ran.calls.filter((call) => call.startsWith("chown"));
    assert.ok(chowns.length > 0 && chowns.every((call) => call.startsWith(`chown -h ${userInfo().username}:${userInfo().username} `)), `${verb}: ${JSON.stringify(chowns)}`);
    const paths = chowns.flatMap((call) => call.split(" ").slice(3)).sort();
    assert.deepEqual(paths, [b.mp, `${b.mp}/dir`, `${b.mp}/dir/inner`, `${b.mp}/file`, `${b.mp}/link`].sort(), `${verb}: the whole tree, the link itself`);
    assert.ok(!paths.includes(outside), `${verb}: nothing outside the mount`);
  }
});

test("mount: the client alone, with fixed arguments; the token in its environment, never an argument any process shows; then the folder's top given to the tool user", async (t) => {
  const b = await box(t);
  const ran = b.run(["mount", DISK, REGION, FOLDER]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.calls, [`argv mount ${DISK}:/${FOLDER} ${b.mp} --region ${REGION}`, "env token", "ps 0", chowned(b)]);
});

test("mount and revoke take an agent's workspace, agents/<agent>/workspace (EXPERIMENTAL, a Codex pane's folder), as a run's", async (t) => {
  for (const verb of ["mount", "revoke"]) {
    const b = await box(t);
    const ran = b.run([verb, DISK, REGION, "agents/a1/workspace"]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.calls[0], `argv mount ${verb === "revoke" ? "--force " : ""}${DISK}:/agents/a1/workspace ${b.mp} --region ${REGION}`);
  }
});

test("mount and revoke of an agent's workspace give its top alone to the tool user, never walking its tree: every writer of a workspace makes its files the tool user's", async (t) => {
  // The live pane: a repo checkout of 8,027 entries, already the tool user's, still took the walk about 120 s on E2B (one
  // lstat per entry, ~15 ms each to Archil), the whole mount step's bound. The clone, the computer's tools and the
  // object API all write a workspace as the tool user; the top is the object API's folder marker, root's.
  for (const verb of ["mount", "revoke"]) {
    const b = await box(t);
    b.tree(`mkdir -p '${b.mp}/repo/src' && echo a > '${b.mp}/repo/file' && echo b > '${b.mp}/repo/src/inner'\n`);
    const ran = b.run([verb, DISK, REGION, "agents/a1/workspace"]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(ran.calls.filter((call) => call.startsWith("chown")), [chowned(b)], `${verb}: the top alone`);
  }
});

test("revoke: the same mount with --force, which takes the folder back from a box that is gone; then the same chown", async (t) => {
  const b = await box(t);
  const ran = b.run(["revoke", DISK, REGION, FOLDER]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.calls, [`argv mount --force ${DISK}:/${FOLDER} ${b.mp} --region ${REGION}`, "env token", "ps 0", chowned(b)]);
});

test("a mount the client refuses gives nothing away: its exit code, and no chown", async (t) => {
  const b = await box(t);
  writeFileSync(join(b.dir, "archil-fails"), "");
  const ran = b.run(["mount", DISK, REGION, FOLDER]);
  assert.equal(ran.status, 1, ran.stderr);
  assert.ok(!ran.calls.some((line) => line.startsWith("chown")), JSON.stringify(ran.calls));
});

test("a mount whose top folder cannot be given to the tool user exits 4, in words: the tools could not write the run's folder", async (t) => {
  const b = await box(t);
  writeFileSync(join(b.dir, "chown-fails"), "");
  const ran = b.run(["mount", DISK, REGION, FOLDER]);
  assert.equal(ran.status, 4, ran.stderr);
  assert.match(ran.stderr, /cannot give .* to /);
});

test("an owner-qualified disk name is a disk too", async (t) => {
  const b = await box(t);
  assert.equal(b.run(["mount", "someone@example.com/agents-disk", REGION, FOLDER]).status, 0);
});

test("checkin acts on the mount alone, and only once it is an archil mount", async (t) => {
  const b = await box(t);
  assert.equal(b.run(["checkin"]).status, 3, "checkin before any mount: nothing is held");
  b.mounted();
  assert.equal(b.run(["checkin"], "").status, 0);
  assert.deepEqual(b.run([]).calls.filter((line) => line.startsWith("argv")), [`argv checkin ${b.mp}`]);
});

test("sync is no verb of the helper's: the resident serve syncs; a sync exits 2 and runs nothing, mounted or not", async (t) => {
  const b = await box(t);
  for (const mounted of [false, true]) {
    if (mounted) b.mounted();
    const ran = b.run(["sync"], "");
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /^agentrun-archil: say mount, revoke, serve or checkin\n$/);
    assert.deepEqual(ran.calls, []);
  }
});

test("run by anyone but root, every verb exits 2 and runs nothing: the provider runs it as root through its own exec, never through sudo", async (t) => {
  const b = await box(t, { root: false });
  b.mounted();
  for (const args of [["mount", DISK, REGION, FOLDER], ["revoke", DISK, REGION, FOLDER], ["serve"], ["checkin"]]) {
    const ran = b.run(args);
    assert.equal(ran.status, 2, `${args[0]}: ${ran.stderr}`);
    assert.match(ran.stderr, /^agentrun-archil: run it as root, through the provider's own exec\n$/, args[0]);
    assert.deepEqual(ran.calls, [], args[0]);
    assert.deepEqual(b.remounts(), [], `${args[0]}: no remount`);
  }
});

test("serve: with the archil mount, it becomes computerd sync-serve with fixed arguments alone, and no token: its stdin is not passed on", async (t) => {
  const b = await box(t);
  b.mounted();
  const ran = b.run(["serve"]);
  assert.equal(ran.status, 0, ran.stderr);
  const gid = spawnSync("id", ["-g", userInfo().username], { encoding: "utf8" }).stdout.trim();
  assert.deepEqual(ran.calls, [`computerd sync-serve --socket ${b.sock} --mountpoint ${b.mp} --mounts ${b.mounts} --archil ${join(b.dir, "archil")} --gid ${gid}`, "stdin 0"]);
});

test("serve takes no argument, and serves only an archil mount: an argument exits 2, nothing mounted exits 3, and neither runs anything", async (t) => {
  const b = await box(t);
  const bare = b.run(["serve"], "");
  assert.equal(bare.status, 3, bare.stderr);
  assert.match(bare.stderr, /nothing is mounted at /);
  b.mounted();
  for (const args of [["serve", "x"], ["serve", "--socket", "/tmp/s"], ["serve", ""]]) {
    const ran = b.run(args, "");
    assert.equal(ran.status, 2, `${JSON.stringify(args)}: ${ran.stderr}`);
  }
  const other = await box(t);
  writeFileSync(other.mounts, `${PROC}tmpfs ${other.mp} tmpfs rw 0 0\n`);
  assert.equal(other.run(["serve"], "").status, 3, "another kind of mount is no archil mount");
  for (const each of [b, other]) assert.deepEqual(each.run([]).calls, []);
});

test("serve runs computerd only while it is root's alone: a file or a folder above it another user may change, or not root's, exits 4 and runs nothing", async (t) => {
  const spoils = [
    ["group-writable", (b) => chmodSync(b.computerd, 0o775)],
    ["world-writable folder", (b) => chmodSync(join(b.dir, "opt"), 0o777)],
    ["a link", (b) => { rmSync(b.computerd); symlinkSync(join(b.dir, "archil"), b.computerd); }],
    ["missing", (b) => rmSync(b.computerd)],
  ];
  for (const [what, spoil] of spoils) {
    const b = await box(t);
    b.mounted();
    spoil(b);
    const ran = b.run(["serve"], "");
    assert.equal(ran.status, 4, `${what}: ${ran.stderr}`);
    assert.match(ran.stderr, /computerd .* is not root's alone/, what);
    assert.deepEqual(ran.calls, [], what);
  }
});

test("checkin first takes serve's socket away, so the resident serve exits, then lets go of the folder", async (t) => {
  const b = await box(t);
  b.mounted();
  mkdirSync(join(b.dir, "run"));
  writeFileSync(b.sock, "");
  const ran = b.run(["checkin"], "");
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(existsSync(b.sock), false, "the socket is gone");
  assert.deepEqual(ran.calls.filter((line) => !line.startsWith("ps ")), [`argv checkin ${b.mp}`]);
});

test("a mount of a folder already mounted there answers at once and runs nothing", async (t) => {
  const b = await box(t);
  b.mounted();
  const ran = b.run(["mount", DISK, REGION, FOLDER], "");
  assert.equal(ran.status, 0);
  assert.deepEqual(ran.calls, []);
});

test("a mount where another folder is mounted already is refused, and runs nothing", async (t) => {
  const b = await box(t);
  b.mounted("agents/a1/runs/r0/work");
  const ran = b.run(["mount", DISK, REGION, FOLDER]);
  assert.equal(ran.status, 2, ran.stderr);
  assert.deepEqual(ran.calls, []);
});

const REFUSED = [
  ["no verb", []],
  ["an unknown verb", ["unmount"]],
  ["a verb of the client's it does not take", ["delegations", DISK]],
  ["a missing folder", ["mount", DISK, REGION]],
  ["an extra argument", ["mount", DISK, REGION, FOLDER, "--force"]],
  ["sync with an argument", ["sync", "/"]],
  ["checkin of another path", ["checkin", "/mnt"]],
  ["a newline in the folder", ["mount", DISK, REGION, `${FOLDER}\nagents/b/runs/r/work`]],
  ["a newline in the disk", ["mount", `${DISK}\nx`, REGION, FOLDER]],
  ["an absolute folder", ["mount", DISK, REGION, `/${FOLDER}`]],
  ["`..` for the run", ["mount", DISK, REGION, "agents/a1/runs/../work"]],
  ["`..` for the agent", ["mount", DISK, REGION, "agents/../runs/r1/work"]],
  ["`..` at the end", ["mount", DISK, REGION, "agents/a1/runs/r1/work/.."]],
  ["`.` for the run", ["mount", DISK, REGION, "agents/a1/runs/./work"]],
  ["an empty segment", ["mount", DISK, REGION, "agents//runs/r1/work"]],
  ["a trailing slash", ["mount", DISK, REGION, `${FOLDER}/`]],
  ["an extra segment", ["mount", DISK, REGION, `${FOLDER}/inputs`]],
  ["the run's whole folder", ["mount", DISK, REGION, "agents/a1/runs/r1"]],
  ["the run's store", ["mount", DISK, REGION, "agents/a1/runs/r1/store"]],
  ["the agent's learning", ["mount", DISK, REGION, "agents/a1/learning"]],
  ["the disk's root", ["mount", DISK, REGION, ""]],
  ["a dotted agent id", ["mount", DISK, REGION, "agents/.a/runs/r1/work"]],
  ["a disk with a path in it", ["mount", "dsk-00000000000baf76:/x", REGION, FOLDER]],
  ["a disk that is a word of a shell", ["mount", "dsk;rm", REGION, FOLDER]],
  ["a disk that climbs", ["mount", "../dsk", REGION, FOLDER]],
  ["a region with a space", ["mount", DISK, "us east", FOLDER]],
  ["a region that is a flag", ["mount", DISK, "--force", FOLDER]],
  ["revoke of the run's whole folder", ["revoke", DISK, REGION, "agents/a1/runs/r1"]],
  ["a folder inside the agent's workspace", ["mount", DISK, REGION, "agents/a1/workspace/x"]],
  ["the agent's workspace with a trailing slash", ["mount", DISK, REGION, "agents/a1/workspace/"]],
  ["a workspace of a run", ["mount", DISK, REGION, "agents/a1/runs/r1/workspace"]],
  ["`..` for the workspace's agent", ["mount", DISK, REGION, "agents/../workspace"]],
  ["a word that starts with workspace", ["mount", DISK, REGION, "agents/a1/workspaces"]],
  ["the agent's whole folder", ["mount", DISK, REGION, "agents/a1"]],
];
for (const [what, args] of REFUSED) {
  test(`refuses ${what}, and runs nothing`, async (t) => {
    const b = await box(t);
    const ran = b.run(args);
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /^agentrun-archil: /);
    assert.deepEqual(ran.calls, []);
  });
}

const BAD_TOKENS = [
  ["no token", ""],
  ["an empty line", "\n"],
  ["a token with a space", "tok archil helper test 0123456789\n"],
  ["a token with a quote", "tok'archil-helper-test-0123456789\n"],
  ["a token too short to be one", "short\n"],
];
for (const [what, stdin] of BAD_TOKENS) {
  test(`refuses ${what} on fd 0, and runs nothing`, async (t) => {
    const b = await box(t);
    const ran = b.run(["mount", DISK, REGION, FOLDER], stdin);
    assert.equal(ran.status, 2, ran.stderr);
    assert.deepEqual(ran.calls, []);
  });
}

test("refuses a mountpoint that is a link, one that is not empty, and one that is another mount", async (t) => {
  const b = await box(t);
  writeFileSync(join(b.mp, "left"), "x");
  assert.equal(b.run(["mount", DISK, REGION, FOLDER]).status, 2, "not empty");
  const linked = await box(t);
  const elsewhere = join(linked.dir, "elsewhere");
  mkdirSync(elsewhere);
  const { rmSync } = await import("node:fs");
  rmSync(linked.mp, { recursive: true });
  symlinkSync(elsewhere, linked.mp);
  assert.equal(linked.run(["mount", DISK, REGION, FOLDER]).status, 2, "a link");
  const other = await box(t);
  writeFileSync(other.mounts, `${PROC}tmpfs ${other.mp} tmpfs rw 0 0\n`);
  assert.equal(other.run(["mount", DISK, REGION, FOLDER]).status, 2, "another mount");
  for (const each of [b, linked, other]) assert.deepEqual(each.run([]).calls, []);
});

test("refuses a mount or revoke while the box's /proc lets a user see another's processes (no hidepid=2 or invisible), exit 4, and runs nothing", async (t) => {
  for (const proc of ["proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\n", "proc /proc proc rw,hidepid=1 0 0\n", "proc /proc proc rw,hidepid=invisible 0 0\nproc /proc proc rw,relatime 0 0\n", ""]) {
    const b = await box(t);
    writeFileSync(b.mounts, proc);
    for (const verb of ["mount", "revoke"]) {
      const ran = b.run([verb, DISK, REGION, FOLDER]);
      assert.equal(ran.status, 4, `${JSON.stringify(proc)}: ${ran.stderr}`);
      assert.match(ran.stderr, /\/proc is not mounted with hidepid=2/);
      assert.deepEqual(ran.calls, []);
    }
  }
  // hidepid=2, as an older kernel names it, is the same as invisible.
  const b = await box(t);
  writeFileSync(b.mounts, "proc /proc proc rw,hidepid=2 0 0\n");
  assert.equal(b.run(["mount", DISK, REGION, FOLDER]).status, 0);
});

test("a mount or revoke first remounts /proc with hidepid=2: a box whose root can is mounted; one whose root cannot is refused as before", async (t) => {
  const bare = "proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\n";
  for (const [verb, force] of [["mount", ""], ["revoke", "--force "]]) {
    const b = await box(t);
    writeFileSync(b.mounts, bare);
    b.remountable();
    const ran = b.run([verb, DISK, REGION, FOLDER]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(b.remounts(), ["-o remount,hidepid=2 /proc"]);
    assert.match(readFileSync(b.mounts, "utf8"), /^proc \/proc proc rw,nosuid,nodev,noexec,relatime,hidepid=invisible /);
    assert.deepEqual(ran.calls, [`argv mount ${force}${DISK}:/${FOLDER} ${b.mp} --region ${REGION}`, "env token", "ps 0", chowned(b)]);
    const stuck = await box(t);
    writeFileSync(stuck.mounts, bare);
    const refused = stuck.run([verb, DISK, REGION, FOLDER]);
    assert.equal(refused.status, 4, refused.stderr);
    assert.match(refused.stderr, /^agentrun-archil: \/proc is not mounted with hidepid=2 \(or invisible\): the run's tools could see the root archil client's processes\n$/);
    assert.deepEqual(stuck.remounts(), ["-o remount,hidepid=2 /proc"], "the remount was tried, and its failure said nothing");
    assert.deepEqual(refused.calls, []);
  }
});

test("netlock is no verb of the helper's: the tools' network is init's own namespace; it exits 2 and runs nothing", async (t) => {
  for (const args of [["netlock"], ["netlock", REGION]]) {
    const b = await box(t);
    const ran = b.run(args, "");
    assert.equal(ran.status, 2, `${JSON.stringify(args)}: ${ran.stderr}`);
    assert.match(ran.stderr, /^agentrun-archil: say mount, revoke, serve or checkin\n$/);
    assert.deepEqual(ran.calls, []);
  }
});

test("the helper runs no firewall program but nft, for egress alone, and names none other", () => {
  const source = readFileSync(HELPER, "utf8");
  for (const word of ["iptables", "ip6tables", "getent", "CAP_NET_ADMIN", "netlock"]) assert.ok(!source.includes(word), `the helper names ${word}`);
  assert.deepEqual(source.split("\n").filter((line) => line.includes('"$NFT"')).length, 1, "nft runs in one place, route()");
});

const EGRESS = "egress=192.0.2.40:18100:42050";
/** The ruleset the helper hands nft for egress, written out here rather than read from the helper. */
const RULESET = [
  "table inet agentrun_archil",
  "delete table inet agentrun_archil",
  "table inet agentrun_archil {",
  "  chain out_redirect {",
  "    type nat hook output priority -100; policy accept;",
  "    meta skuid 0 meta nfproto ipv4 tcp dport { 8100, 32050 } redirect to :3129",
  "  }",
  "  chain out_fence {",
  "    type filter hook output priority 0; policy accept;",
  "    tcp dport { 8100, 32050 } reject with tcp reset",
  "  }",
  "}",
].map((line) => `rule ${line}`);

test("mount and revoke with egress start the relay, then set the redirect, then run the client: in that order, the token reaching the client alone", async (t) => {
  for (const [verb, force] of [["mount", ""], ["revoke", " --force"]]) {
    const b = await box(t);
    const ran = b.run([verb, DISK, REGION, FOLDER, EGRESS]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(ran.calls, [
      "computerd archil-relay --gateway 192.0.2.40 --mount-lane 18100 --data-lane 42050",
      "stdin 0",
      "nft -f -",
      ...RULESET,
      `argv mount${force} ${DISK}:/${FOLDER} ${b.mp} --region ${REGION}`,
      "env token",
      "ps 0",
      chowned(b),
    ]);
  }
});

test("without egress, a mount starts no relay and sets no firewall, as before", async (t) => {
  const b = await box(t);
  const ran = b.run(["mount", DISK, REGION, FOLDER]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(!ran.calls.some((call) => call.startsWith("computerd") || call.startsWith("nft")), ran.calls.join("\n"));
});

test("a relay or a redirect that cannot be set exits 4, in words, and the client never runs", async (t) => {
  for (const [what, calls] of [["computerd", 2], ["nft", 3 + RULESET.length]]) {
    const b = await box(t);
    b.fail(what);
    const ran = b.run(["mount", DISK, REGION, FOLDER, EGRESS]);
    assert.equal(ran.status, 4, `${what}: ${ran.stderr}`);
    assert.match(ran.stderr, /nothing is mounted/);
    assert.equal(ran.calls.length, calls, `${what}: ${ran.calls.join("\n")}`);
    assert.ok(!ran.calls.some((call) => call.startsWith("argv")), `${what}: the client ran`);
  }
});

test("egress starts the relay only while computerd is root's alone: else exit 4, and nothing runs", async (t) => {
  const b = await box(t);
  chmodSync(b.computerd, 0o775);
  const ran = b.run(["mount", DISK, REGION, FOLDER, EGRESS]);
  assert.equal(ran.status, 4, ran.stderr);
  assert.deepEqual(ran.calls, []);
});

for (const egress of [
  "egress=",
  "egress=192.0.2.40",
  "egress=192.0.2.40:18100",
  "egress=192.0.2.40:18100:18100",
  "egress=192.0.2.40:8100:42050",
  "egress=192.0.2.40:18100:32050",
  "egress=192.0.2.40:0:42050",
  "egress=192.0.2.40:65536:42050",
  "egress=192.0.2.400:18100:42050",
  "egress=proxy.internal:18100:42050",
  "egress=192.0.2.40:18100:42050:1",
  "egress=192.0.2.40:018100:42050",
  "gateway=192.0.2.40:18100:42050",
  "192.0.2.40:18100:42050",
]) {
  test(`refuses ${JSON.stringify(egress)}, and runs nothing`, async (t) => {
    const b = await box(t);
    const ran = b.run(["mount", DISK, REGION, FOLDER, egress]);
    assert.equal(ran.status, 2, ran.stderr);
    assert.deepEqual(ran.calls, []);
  });
}

/** Regions, and whether the one rule takes each: a provider, a dash and its region, lowercase letters, digits and dashes. */
const REGIONS = [
  ["aws-us-east-1", true],
  ["gcp-us-central1", true],
  ["aws-eu-west-2", true],
  [`a-${"b".repeat(63)}`, true],
  [`a-${"b".repeat(64)}`, false],
  ["useast1", false],
  ["aws-", false],
  ["-aws-us-east-1", false],
  ["aws--us", false],
  ["AWS-us-east-1", false],
  ["aws_us_east_1", false],
  ["us east", false],
  ["--force", false],
  ["", false],
];

test("the region has one rule, ARCHIL_REGION, which archilRefusals and the helper apply alike: each takes and refuses the same table", async (t) => {
  // Review (#1994, P2-5): the helper took any lowercase run of letters, digits and dashes, archilRefusals one with a dash.
  const { ARCHIL_REGION, archilRefusals } = await import("../dist/mount-archil.js");
  assert.equal(typeof ARCHIL_REGION, "string", "the rule is a pattern string, so the helper's grep -Ex and the TypeScript RegExp read the same text");
  assert.ok(readFileSync(HELPER, "utf8").includes(`matches "$region" '${ARCHIL_REGION}'`), "the helper checks the region with ARCHIL_REGION, as written");
  const spec = (region) => ({ image: "x", lifetimeMs: 60_000, network: "none", labels: { "agentrun.run": "r1", "agentrun.epoch": "3" }, mount: { kind: "archil", disk: DISK, region, folder: FOLDER, token: TOKEN } });
  for (const [region, taken] of REGIONS) {
    const refused = archilRefusals(spec(region)).some((r) => r.field === "mount" && /region/.test(r.message));
    assert.equal(refused, !taken, `archilRefusals ${taken ? "takes" : "refuses"} ${JSON.stringify(region)}`);
    const b = await box(t);
    const ran = b.run(["mount", DISK, region, FOLDER]);
    assert.equal(ran.status, taken ? 0 : 2, `the helper ${taken ? "takes" : "refuses"} ${JSON.stringify(region)}: ${ran.stderr}`);
    if (!taken) assert.deepEqual(ran.calls, [], `nothing ran for ${JSON.stringify(region)}`);
  }
});

// Keep the box's real scratch tree. Stand in for privileged operations, account lookups and the second client.
// The recorded mount table is the kernel's side of each bind, remount, cover and unmount.
const python = spawnSync("python3", ["-IS", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
const SHARE = ["share", DISK, REGION, "agents/a1"];
async function sharedBox(t, { tree = "", version = "1.2.0-1797639690", home = "/work", owner = 2510, top = 0, sudo = false, setuid = false, uid = 2510 } = {}) {
  const b = await box(t);
  const { dir, mp, mounts } = b;
  const bin = join(dir, "bin");
  mkdirSync(join(dir, "proc"));
  mkdirSync(bin);
  const cmd = (name, script) => writeFileSync(join(bin, name), "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
  const helper = join(dir, "agentrun-archil");
  const passwd = join(dir, "passwd");
  writeFileSync(passwd, `agentrun-tool:x:2510:2510::${home}:/bin/sh\n`);
  writeFileSync(helper, readFileSync(helper, "utf8")
    .replace(/^PATH=/m, `PATH=${bin}:`)
    .replace("command -v sudo", `test -x ${bin}/sudo`)
    .replace(/^PROC_ROOT=.*/m, `PROC_ROOT=${dir}/proc`)
    .replace(/^PYTHON=.*/m, `PYTHON=${python}`)
    .replace(/^SHARED_BINARY=.*/m, `SHARED_BINARY=${bin}/shared`)
    .replace(/^SHARED=.*/m, `SHARED=${bin}/shared`)
    .replace(/^TOOL_UID=.*/m, "TOOL_UID=2510")
    .replace(/^TOOL=.*/m, "TOOL=agentrun-tool")
    .replace(/^PASSWD=.*/m, `PASSWD=${passwd}`)
    .replace(/^FIND=.*/m, `FIND=${bin}/find`)
    .replace(/^MOUNT=.*/m, `MOUNT=${bin}/mount`)
    .replace(/^UMOUNT=.*/m, `UMOUNT=${bin}/umount`));
  cmd("id", `if [ "$#" -gt 1 ]; then echo ${uid}; else /usr/bin/id "$@"; fi`);
  if (sudo) cmd("sudo", "exit 1");
  cmd("find", setuid ? "echo /bin/suid" : "exit 0");
  cmd("stat", `case "$*" in
    "-c %u ${mp}") if grep -q fuse.archil '${mounts}'; then echo ${top === 0 ? process.getuid() : top}; else /usr/bin/stat "$@"; fi ;;
    "-c %u ${mp}/agents/a1") echo ${owner} ;;
    *) exec /usr/bin/stat "$@" ;;
  esac`);
  cmd("setpriv", `echo "probe $*" >> '${dir}/calls'
    case "$*" in
      *"test -w ${mp}/agents/a1") [ ! -e '${dir}/write-fails' ] ;;
      *"test -w "*|*"test -x ${mp}/secret"*) exit 1 ;;
      *"id -u") echo 2510 ;;
      *) exit 0 ;;
    esac`);
  cmd("shared", `[ "$ARCHIL_AUTO_UPGRADE" = false ] || exit 8
    echo "shared $*" >> '${dir}/calls'
    case "$1" in
      --version) echo 'Archil Client: v${version}, 1001' ;;
      mount)
        [ "$ARCHIL_MOUNT_TOKEN" = '${TOKEN}' ] || exit 9
        chmod 755 "$3"
        echo "$2[${REGION}] $3 fuse.archil ${SHARED_CLIENT_OPTIONS} 0 0" >> '${mounts}'
        ${tree}
        [ ! -e '${dir}/mount-fails' ] || { echo "$ARCHIL_MOUNT_TOKEN" >&2; exit 1; } ;;
      unmount) [ ! -e '${dir}/busy-fails' ] || exit 1
        echo '${PROC.trim()}' > '${mounts}' ;;
      sync) exit 0 ;;
      *) exit 7 ;;
    esac`);
  cmd("mount", `echo "mount $*" >> '${dir}/calls'
    for last do :; done
    [ "$last" != /proc ] || exit 0
    if [ "$*" = "-o remount,bind,rw,nosuid,nodev $last" ]; then
      [ ! -e '${dir}/remount-fails' ] || exit 1
      exec sed -i "s| $last fuse.archil rw,| $last fuse.archil rw,nosuid,nodev,|" '${mounts}'
    fi
    [ ! -e '${dir}/bind-fails' ] || exit 1
    case "$*" in
      *tmpfs*) echo "agentrun-hidden $last tmpfs ro,nosuid,nodev,mode=700 0 0" >> '${mounts}' ;;
      *remount*) sed -i "\\| $last |d" '${mounts}'; echo "${DISK} $last fuse.archil ro,nosuid,nodev 0 0" >> '${mounts}' ;;
      *) echo "${DISK} $last fuse.archil rw,nosuid,nodev 0 0" >> '${mounts}' ;;
    esac`);
  cmd("umount", `echo "uncover $*" >> '${dir}/calls'; for last do :; done; sed -i "\\| $last |d" '${mounts}'`);
  // Root makes folders in the 0555 mountpoint; this user has to open it first.
  cmd("mkdir", `[ "$3" != '${mp}/agents' ] || chmod 755 '${mp}'; exec /bin/mkdir "$@"`);
  chmodSync(mp, 0o555);
  t.after(() => { if (existsSync(mp)) chmodSync(mp, 0o755); });
  return b;
}

test("share sets nosuid and nodev on the disk's writable root", async t => {
  const b = await sharedBox(t);
  const r = b.run(SHARE);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.calls.includes(`mount -o remount,bind,rw,nosuid,nodev ${b.mp}`));
  assert.ok(readFileSync(b.mounts, "utf8").includes(` ${b.mp} fuse.archil rw,nosuid,nodev,relatime,user_id=0,group_id=0,allow_other 0 0\n`));
});

test("share keeps init stopped until rollback removes a disk whose remount failed", async t => {
  const b = await sharedBox(t);
  const init = await program(t, b, { daemon: true });
  b.fail("remount");
  const client = join(b.dir, "bin/shared");
  writeFileSync(client, readFileSync(client, "utf8").replace("unmount)", `unmount)
        grep -q ') T ' '${init.proc}/stat' && echo 'init stopped' >> '${b.dir}/calls'\n`));
  const r = b.run(SHARE);
  assert.equal(r.status, 4);
  assert.equal(r.stderr, `agentrun-archil: could not set nosuid and nodev on ${b.mp}\n`);
  assert.deepEqual(r.calls.slice(-2), [`shared unmount ${b.mp}`, "init stopped"]);
  assert.equal(readFileSync(b.mounts, "utf8"), PROC);
  assert.doesNotMatch(readFileSync(join(init.proc, "stat"), "utf8"), /\) T /);
});

test("share mounts the root with the second client and locks down each top-level name before giving away only the new cwd", async t => {
  const b = await sharedBox(t, { tree: `mkdir -p "$3/agents/a2" "$3/secret" "$3/.git/hooks"
    echo hello > "$3/agents/a2/file"
    for f in .gitconfig .profile .git/hooks/post-checkout; do echo "touch '$3/ran'" > "$3/$f"; done` });
  const r = b.run([...SHARE, "hidden=secret", "hidden=.other", "readOnly=desk"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.calls.includes(`shared mount ${DISK} ${b.mp} --region ${REGION}`));
  assert.deepEqual(r.calls.filter(s => s.startsWith("chown ")), [`chown -h 2510:2510 ${b.mp}/agents/a1`]);
  assert.ok(!r.calls.join(" ").includes(TOKEN));
  assert.ok(!existsSync(join(b.mp, "ran")));
  assert.equal(readFileSync(join(b.mp, "agents/a2/file"), "utf8"), "hello\n");
  const mounts = readFileSync(b.mounts, "utf8");
  for (const name of ["repos", "desk", "secret", ".other"]) {
    const path = join(b.mp, name);
    assert.ok(existsSync(path));
    const hidden = ["secret", ".other"].includes(name);
    assert.ok(mounts.includes(` ${path} ${hidden ? "tmpfs" : "fuse.archil"} ro,nosuid,nodev`));
    assert.ok(r.calls.some(line => line.startsWith("mount ") && line.includes("nosuid") && line.includes("nodev") && line.endsWith(path)));
    if (hidden) assert.ok(r.calls.some(line => line.includes("mode=0700") && line.endsWith(path)));
  }
  assert.ok(b.run(["serve"]).calls.some(line => line.includes(`--archil ${b.dir}/bin/shared`)));
  const end = b.run(["checkin"]);
  assert.equal(end.status, 0, end.stderr);
  assert.deepEqual(end.calls.filter(s => s.startsWith("shared ")).slice(-2), [`shared sync ${b.mp}`, `shared unmount ${b.mp}`]);
  assert.ok(!end.calls.some(s => /checkin|--force/.test(s)));
});

test("share alone mounts the agent's folder alone at its own path, and serve and checkin find it there", async t => {
  const b = await sharedBox(t);
  const at = `${b.mp}/agents/a1`;
  const r = b.run([...SHARE, "alone"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.calls.includes(`shared mount ${DISK}:/agents/a1 ${at} --region ${REGION}`));
  assert.ok(!r.calls.some(line => /^chown |tmpfs/.test(line)), "nothing of the rest of the disk to protect or give away");
  assert.deepEqual(readFileSync(b.mounts, "utf8").split("\n").filter(line => line.includes(b.mp)).map(line => line.split(" ").slice(0, 2)), [[`${DISK}:/agents/a1[${REGION}]`, at]]);
  const served = b.run(["serve"]);
  assert.equal(served.status, 0, served.stderr);
  assert.ok(served.calls.some(line => line.includes(`--mountpoint ${at} `) && line.includes(`--archil ${b.dir}/bin/shared`)));
  const end = b.run(["checkin", "end"]);
  assert.equal(end.status, 0, end.stderr);
  assert.deepEqual(end.calls.filter(s => s.startsWith("shared ")).slice(-2), [`shared sync ${at}`, `shared unmount ${at}`]);
  assert.ok(!existsSync(join(b.mp, "agents")), "the computer's folders are empty again");
  assert.equal(b.run(["checkin"]).status, 3);
  for (const args of [[...SHARE, "alone", "alone"], [...SHARE, "alone", "hidden=server"], [...SHARE, "readOnly=desk", "alone"]]) {
    assert.equal((await sharedBox(t)).run(args).status, 2, args.join(" "));
  }
});

test("a second shared mount and a busy unmount leave the first computer's disk alone", async t => {
  const first = await sharedBox(t);
  const second = await sharedBox(t, { tree: 'mkdir -p "$3/agents/a1" "$3/repos"' });
  for (const b of [first, second]) {
    const r = b.run(SHARE);
    assert.equal(r.status, 0, r.stderr);
    if (b === second) assert.ok(!r.calls.some(line => line.startsWith("chown ")));
  }
  second.fail("busy");
  const busy = second.run(["checkin"]);
  assert.notEqual(busy.status, 0);
  assert.match(busy.stderr, /busy|open/);
  assert.match(readFileSync(second.mounts, "utf8"), /repos fuse.archil ro/);
  rmSync(join(second.dir, "busy-fails"));
  assert.equal(second.run(["checkin"]).status, 0);
  assert.match(readFileSync(first.mounts, "utf8"), /repos fuse.archil ro/);
});

test("share refuses bad arguments and unsafe images before mounting", async t => {
  for (const args of [SHARE.slice(0, 3), [...SHARE.slice(0, 3), "agents/.."], [...SHARE, "hidden=../x"], [...SHARE, "hidden=.."], [...SHARE, "readOnly=agents"], [...SHARE, "hidden=repos"], [...SHARE, "folder=x"]]) {
    const r = (await sharedBox(t)).run(args);
    assert.equal(r.status, 2);
    assert.deepEqual(r.calls, []);
  }
  for (const [options, words] of [[{ version: "0.10.1" }, /1\.2\.0/], [{ home: "/workspace/home" }, /home/i], [{ uid: 0 }, /root/], [{ sudo: true }, /sudo/], [{ setuid: true }, /setuid/], [{}, /0555/]]) {
    const b = await sharedBox(t, options);
    if (!Object.keys(options).length) chmodSync(b.mp, 0o755);
    const r = b.run(SHARE);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, words);
    assert.ok(!r.calls.some(line => line.startsWith("shared mount")));
  }
});

test("share rolls back failures including links, wrong owners, partial mount, bind and access failures", async t => {
  for (const [options, failure, words] of [
    [{ tree: 'ln -s / "$3/repos"' }], [{ tree: 'ln -s / "$3/agents"' }],
    [{ tree: 'mkdir "$3/agents"; ln -s / "$3/agents/a1"' }],
    [{ tree: 'mkdir -p "$3/agents/a1"', owner: 1234 }, null, /1234.*2510/],
    [{ top: 1234 }, null, /root/], [{}, "mount"], [{}, "bind"], [{}, "write"],
  ]) {
    const b = await sharedBox(t, options);
    if (failure) b.fail(failure);
    const r = b.run(SHARE);
    assert.equal(r.status, 4, r.stderr);
    if (words) assert.match(r.stderr, words);
    assert.ok(!r.stderr.includes(TOKEN));
    assert.ok(r.calls.includes(`shared unmount ${b.mp}`));
    if (failure !== "write") assert.ok(!r.calls.some(line => line.startsWith("chown ")));
    assert.equal(readFileSync(b.mounts, "utf8"), PROC);
  }
});

// Only one uid maps in this namespace. Keep the account and /proc privacy
// stand-ins, but enforce the disk protections and busy unmount in the kernel.
test("two shared roots see one disk, enforce read-only binds and restore covers on busy unmount", async t => {
  const disk = await scratch(t);
  if (spawnSync("unshare", ["-rm", "mount", "-t", "tmpfs", "tmpfs", disk]).status !== 0) return t.skip("needs user and mount namespaces");
  const boxes = [await sharedBox(t), await sharedBox(t)];
  for (const box of boxes) {
    const helper = join(box.dir, "agentrun-archil");
    writeFileSync(helper, readFileSync(helper, "utf8")
      .replaceAll("fuse.archil", "tmpfs")
      .replace(/^ROOT_UID=.*/m, "ROOT_UID=0")
      .replace(/^UMOUNT=.*/m, "UMOUNT=/usr/bin/umount")
      .replace('  if [ "$verb" = share ] && listed any;', '  MOUNTS=/proc/self/mounts\n  if [ "$verb" = share ] && listed any;')
      .replace('  if ! listed tmpfs;', '  MOUNTS=/proc/self/mounts\n  if ! listed tmpfs;'));
    writeFileSync(join(box.dir, "bin/mount"), '#!/bin/sh\n[ "$3" = /proc ] || exec /usr/bin/mount "$@"\n');
    writeFileSync(join(box.dir, "bin/shared"), `#!/bin/sh
      case "$1" in
        --version) echo v1.2.0-1797639690 ;;
        mount) /usr/bin/mount --bind "$DISK" "$3" ;;
        sync) sync "$2" ;;
        unmount) /usr/bin/umount "$2" ;;
        *) exit 1 ;;
      esac\n`);
  }
  const result = spawnSync("unshare", ["-rm", "sh", "-ec", `
    mount -t tmpfs -o mode=0755 "$SOURCE" "$DISK"
    mkdir "$DISK/secret"
    touch "$DISK/secret/private"
    for d in "$A" "$B"; do
      printf '%s\\n' example-only-for-tests | "$d/agentrun-archil" share "$SOURCE" "$REGION" agents/a1 hidden=secret readOnly=desk
      test -z "$(ls -A "$d/workspace/secret")"
      for name in repos desk; do
        if touch "$d/workspace/$name/new" 2>/dev/null; then exit 1; fi
      done
    done
    echo hi > "$DISK/repos/seen"
    test "$(cat "$B/workspace/repos/seen")" = hi
    echo answer > "$B/workspace/agents/a1/file"
    exec 8<"$B/workspace/agents/a1/file"
    if "$B/agentrun-archil" checkin; then exit 1; fi
    test -z "$(ls -A "$B/workspace/secret")"
    if touch "$B/workspace/repos/new" 2>/dev/null; then exit 1; fi
    exec 8<&-
    python3 -IS - "$B" <<'SERVER'
import subprocess, os, sys
from pathlib import Path
box = Path(sys.argv[1])
server = """
import http.server, signal
from pathlib import Path
httpd = http.server.HTTPServer(("127.0.0.1", 0), http.server.BaseHTTPRequestHandler)
def stop(*_):
    Path("workspace/agents/a1/last").write_text("saved")
    sys.exit(0)
import sys
signal.signal(signal.SIGTERM, stop)
httpd.timeout = .001
print("ready", flush=True)
while True:
    if Path("workspace/secret/private").exists():
        Path("leak").touch()
    httpd.handle_request()
"""
with subprocess.Popen([sys.executable, "-IS", "-c", server], cwd=box, stdout=subprocess.PIPE, text=True) as child:
    try:
        assert child.stdout.readline().strip() == "ready"
        proc = box / "proc" / str(child.pid)
        proc.mkdir()
        for name in ("stat", "cmdline", "exe"):
            (proc/name).symlink_to(Path("/proc")/str(child.pid)/name)
        (proc/"status").write_text("Uid: 2510 2510 2510 2510")
        helper = str(box / "agentrun-archil")
        busy = subprocess.run([helper, "checkin"], capture_output=True)
        assert busy.returncode == 4 and b"busy" in busy.stderr and child.poll() is None
        assert not (box/"workspace/secret/private").exists()
        subprocess.run([helper, "checkin", "end"], check=True)
        assert child.wait(timeout=2) == 0 and not (box/"leak").exists()
    finally:
        if child.poll() is None:
            child.kill()
SERVER
    test "$(cat "$A/workspace/agents/a1/last")" = saved
    test -z "$(ls -A "$B/workspace")"
    test "$(cat "$A/workspace/agents/a1/file")" = answer
    "$A/agentrun-archil" checkin
    test -z "$(ls -A "$A/workspace")"
  `], { encoding: "utf8", env: { PATH: process.env.PATH, A: boxes[0].dir, B: boxes[1].dir, DISK: disk, SOURCE: DISK, REGION } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /busy/);
});

// Only children of this fixture appear in its private process list. The helper
// uses real pidfds for these processes, never the uid of the test runner.
async function program(t, b, { ignore = false, daemon = false } = {}) {
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const server = require("node:http").createServer((req,res) => res.end("running"));
    server.listen(0, "127.0.0.1", () => process.stdout.write("ready"));
    process.on("SIGTERM", () => {
      if (${ignore}) return;
      fs.appendFileSync("calls", "last write\\n");
      fs.writeFileSync("last", "saved");
      process.exit(0);
    });
  `, "init"], { cwd: b.dir });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("error", reject);
    child.once("exit", () => reject(new Error("server ended before listening")));
  });
  const proc = join(b.dir, "proc", String(child.pid));
  mkdirSync(proc);
  const actual = "/proc/" + child.pid;
  for (const file of ["stat", "task"]) symlinkSync(join(actual, file), join(proc, file));
  writeFileSync(join(proc, "status"), "Uid:\t2510\t2510\t2510\t2510\n");
  symlinkSync(daemon ? b.computerd : process.execPath, join(proc, "exe"));
  writeFileSync(join(proc, "cmdline"), daemon ? "computerd\0init\0" : "server\0");
  return { child, proc };
}

test("ordinary checkin and a second share refuse a live program without disturbing protections or the program", async t => {
  const first = await sharedBox(t);
  const other = await sharedBox(t);
  assert.equal(first.run([...SHARE, "hidden=secret"]).status, 0);
  const original = readFileSync(first.mounts, "utf8");
  const { child } = await program(t, first);
  symlinkSync(join(first.dir, "proc", String(child.pid)), join(other.dir, "proc", String(child.pid)));
  for (const [box, args] of [[first, ["checkin"]], [other, SHARE]]) {
    const r = box.run(args);
    assert.match(r.stderr, /busy/);
    assert.equal(r.status, 4);
    assert.ok(!r.calls.some(line => /uncover|shared unmount|last write/.test(line)));
    if (box === other) assert.ok(!r.calls.some(line => /shared mount/.test(line)));
    assert.equal(readFileSync(first.mounts, "utf8"), original);
    assert.equal(child.kill(0), true);
  }
});

test("ending a shared computer stops a web server before sync and unmount, even when it ignores TERM", async t => {
  for (const ignore of [false, true]) {
    const b = await sharedBox(t);
    assert.equal(b.run([...SHARE, "hidden=secret"]).status, 0);
    const { child } = await program(t, b, { ignore });
    const result = b.run(["checkin", "end"]);
    assert.equal(result.status, 0, result.stderr);
    const order = result.calls.filter(line => /last write|shared sync|uncover|shared unmount/.test(line));
    if (!ignore) {
      assert.equal(order.shift(), "last write");
      assert.equal(readFileSync(join(b.dir, "last"), "utf8"), "saved");
    }
    assert.match(order[0], /^shared sync/);
    assert.match(order[1], /^uncover/);
    assert.match(order.at(-1), /^shared unmount/);
    assert.equal(readFileSync(b.mounts, "utf8"), PROC);
    await new Promise(resolve => child.once("exit", resolve));
    assert.equal(child.signalCode, ignore ? "SIGKILL" : null);
  }
});

test("restart ends a stale computer's background program before mounting and tells it once", async t => {
  const b = await sharedBox(t);
  await program(t, b);
  const result = b.run([...SHARE, "restart"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^Background programs were ended\.\n$/);
  assert.ok(result.calls.indexOf("last write") < result.calls.findIndex(line => line.startsWith("shared mount")));
});

test("init cannot start another command across a shared transition, and a late program blocks uncovering", async t => {
  const b = await sharedBox(t);
  assert.equal(b.run([...SHARE, "hidden=secret"]).status, 0);
  const init = await program(t, b, { daemon: true });
  const late = await program(t, b);
  renameSync(late.proc, join(b.dir, "late"));
  const client = join(b.dir, "bin/shared");
  writeFileSync(client, readFileSync(client, "utf8").replace("sync) exit 0", `sync)
    grep -q ') T ' '${init.proc}/stat' || exit 7
    mv '${b.dir}/late' '${late.proc}'
    exit 0`));
  const r = b.run(["checkin", "end"]);
  assert.match(r.stderr, /busy/);
  assert.ok(!r.calls.some(line => /uncover|shared unmount/.test(line)));
  assert.match(readFileSync(b.mounts, "utf8"), /agentrun-hidden/);
  assert.doesNotMatch(readFileSync(join(init.proc, "stat"), "utf8"), /\) T /);
});

test("a new program before the mount blocks it and the helper resumes init without touching the disk", async t => {
  const b = await sharedBox(t);
  const init = await program(t, b, { daemon: true });
  const late = await program(t, b);
  renameSync(late.proc, join(b.dir, "late"));
  const helper = join(b.dir, "agentrun-archil");
  writeFileSync(helper, readFileSync(helper, "utf8").replace('    gate "$mode"', `    gate "$mode"
    grep -q ') T ' '${init.proc}/stat' || exit 7
    mv '${b.dir}/late' '${late.proc}'`));
  const r = b.run([...SHARE, "restart"]);
  assert.match(r.stderr, /busy/);
  assert.ok(!r.calls.some(line => /shared mount|last write/.test(line)));
  assert.doesNotMatch(readFileSync(join(init.proc, "stat"), "utf8"), /\) T /);
});

test("a program the helper cannot signal keeps every cover in place and reports busy", async t => {
  const b = await sharedBox(t);
  assert.equal(b.run([...SHARE, "hidden=secret"]).status, 0);
  const original = readFileSync(b.mounts, "utf8");
  const helper = join(b.dir, "agentrun-archil");
  const { child } = await program(t, b);
  writeFileSync(helper, readFileSync(helper, "utf8").replace("signal.pidfd_send_signal(fd, sig)", "raise PermissionError()"));
  const r = b.run(["checkin", "end"]);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /busy/);
  assert.equal(readFileSync(b.mounts, "utf8"), original);
  assert.ok(!r.calls.some(line => /shared sync|uncover|shared unmount/.test(line)));
  assert.equal(child.kill(0), true);
});

for (const signal of ["KILL", "TERM", "HUP", "INT"]) test(`checkin interrupted by ${signal} while init is stopped releases admission or hands it to the next lock holder`, async t => {
  const b = await sharedBox(t);
  assert.equal(b.run([...SHARE, "hidden=secret"]).status, 0);
  const init = await program(t, b, { daemon: true });
  const client = join(b.dir, "bin/shared");
  const original = readFileSync(client, "utf8");
  writeFileSync(client, original.replace("sync) exit 0", `sync)
    grep -q ') T ' '${init.proc}/stat' || exit 7
    kill -${signal} "$PPID"
    exit 0`));
  const interrupted = b.run(["checkin"]);
  assert.notEqual(interrupted.status, 0);
  assert.match(readFileSync(b.mounts, "utf8"), /agentrun-hidden/);
  const stopped = () => /\) T /.test(readFileSync(join(init.proc, "stat"), "utf8"));
  assert.equal(stopped(), signal === "KILL", "only KILL bypasses the exit trap");
  writeFileSync(client, original);
  const next = b.run(["checkin"]);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(readFileSync(b.mounts, "utf8"), PROC);
  assert.equal(stopped(), false, "the lock holder resumed init");
});

test("TERM just after uncovering a hidden folder restores the protections before resuming init", async t => {
  const b = await sharedBox(t);
  assert.equal(b.run([...SHARE, "hidden=secret"]).status, 0);
  const init = await program(t, b, { daemon: true });
  const umount = join(b.dir, "bin/umount");
  writeFileSync(umount, readFileSync(umount, "utf8") + 'if [ "${last##*/}" = secret ]; then kill -TERM "$PPID"; fi\n');
  const r = b.run(["checkin"]);
  assert.notEqual(r.status, 0);
  const mounts = readFileSync(b.mounts, "utf8");
  assert.match(mounts, /agentrun-hidden .*\/secret tmpfs ro,nosuid,nodev/);
  assert.match(mounts, /\/repos fuse.archil ro,nosuid,nodev/);
  assert.doesNotMatch(readFileSync(join(init.proc, "stat"), "utf8"), /\) T /);
});
