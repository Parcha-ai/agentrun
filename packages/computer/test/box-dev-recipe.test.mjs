// The dev box image (box/dev/Dockerfile, which runs box/dev/install-dev.sh on the box image, published by release.yml's
// box job), read as text: no network and no docker (test/docker/box-dev.docker.test.mjs runs it). It is built FROM
// the box image the box job published, its tag covers the box recipe's hash, every release download is pinned by
// sha256 (pnpm's by sha512) at the versions this repository builds with, and agentrun-dev-services serves 127.0.0.1
// alone, as a user that is not root.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { DEV_RECIPE, devRecipeHash, recipeHash } from "../box/recipe.mjs";

const dev = (name) => new URL(`../box/dev/${name}`, import.meta.url);
const read = (name) => readFileSync(dev(name), "utf8");
const repo = (name) => readFileSync(new URL(`../../../${name}`, import.meta.url), "utf8");
const DOCKERFILE = read("Dockerfile");
const INSTALL = read("install-dev.sh").replace(/\\\n\s*/g, " ");
const SERVICES = read("agentrun-dev-services");
const INSTRUCTIONS = DOCKERFILE.replace(/\\\n/g, " ").split("\n").filter((line) => line.trim() && !line.startsWith("#"));
const pin = (name) => new RegExp(`^${name}=(\\S+)$`, "m").exec(INSTALL)?.[1];
/** "1.27.5" as [1, 27, 5]. */
const parts = (version) => version.split(".").map(Number);
const atLeast = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};

test("the dev Dockerfile builds FROM the box image it is given, copies install-dev.sh and the helper alone, and runs the one build step", () => {
  assert.deepEqual(INSTRUCTIONS, [
    "ARG BOX_IMAGE",
    "FROM ${BOX_IMAGE}",
    "COPY install-dev.sh /tmp/agentrun-box-dev/install-dev.sh",
    "COPY agentrun-dev-services /tmp/agentrun-box-dev/agentrun-dev-services",
    "COPY op /tmp/agentrun-box-dev/op",
    "RUN sh /tmp/agentrun-box-dev/install-dev.sh && rm -rf /tmp/agentrun-box-dev",
  ]);
  assert.deepEqual([...DEV_RECIPE], ["dev/Dockerfile", "dev/install-dev.sh", "dev/agentrun-dev-services", "dev/op"], "a change to any of them is a new dev image");
});

test("the dev recipe's hash covers the box recipe's: a changed box, or a changed dev file, is a new dev image", (t) => {
  const copy = mkdtempSync(join(tmpdir(), "box-dev-recipe-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL("../box/", import.meta.url)), copy, { recursive: true });
  const before = devRecipeHash(copy);
  assert.equal(before, devRecipeHash(), "the copy is the recipe");
  assert.match(before, /^[0-9a-f]{12}$/);
  assert.notEqual(before, recipeHash(copy));
  writeFileSync(join(copy, "install.sh"), `${readFileSync(join(copy, "install.sh"), "utf8")}# changed\n`);
  const boxChanged = devRecipeHash(copy);
  assert.notEqual(boxChanged, before, "a box change");
  writeFileSync(join(copy, "dev/agentrun-dev-services"), `${readFileSync(join(copy, "dev/agentrun-dev-services"), "utf8")}# changed\n`);
  assert.notEqual(devRecipeHash(copy), boxChanged, "a dev change");
});

test("install-dev.sh is POSIX shell that stops at the first failure, reads the network over https alone, and checks each download by its pinned sum before unpacking it", () => {
  const script = read("install-dev.sh");
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.match(script, /^set -eu$/m);
  assert.equal(spawnSync("sh", ["-n", fileURLToPath(dev("install-dev.sh"))]).status, 0, "sh reads it");
  const code = INSTALL.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  assert.ok(!/\[\[|\bfunction\b|<<<|\bsource\b/.test(code), "no bash");
  assert.match(INSTALL, /curl -fsSL --proto =https -o "\$2" "\$1"\n\techo "\$3  \$2" \| "\$4" -c -/, "fetch checks the sum right after the download");
  assert.deepEqual([...INSTALL.matchAll(/https?:\/\/[^\s"']+/g)].map((match) => match[0]), [
    "https://go.dev/dl/go${GO_VERSION}.linux-${go_arch}.tar.gz",
    "https://nodejs.org/dist/v${NODE22_VERSION}/node-v${NODE22_VERSION}-linux-${node_arch}.tar.xz",
    "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${bun_arch}.zip",
    "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv_arch}-unknown-linux-gnu.tar.gz",
    "https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz",
  ]);
  for (const name of ["GO", "NODE22", "BUN", "UV"]) for (const arch of ["AMD64", "ARM64"]) assert.match(pin(`${name}_SHA256_${arch}`) ?? "", /^[0-9a-f]{64}$/, `${name} ${arch}`);
  assert.match(pin("PNPM_SHA512") ?? "", /^[0-9a-f]{128}$/);
  assert.equal(INSTALL.match(/\bfetch "https/g)?.length, 5, "every download goes through fetch");
  assert.equal(INSTALL.match(/\| sh\b|\| bash\b/g), null, "no script piped into a shell");
  assert.match(INSTALL, /^""\) packages; go_release; node22_release; bun_release; uv_release; pnpm_release; services; setid_stripped; checked ;;$/m, "the whole build, in order");
});

test("the pins are the versions this repository builds with: pnpm its packageManager, bun its .bun-version, Go at least its go.mod's, Node 22 beside the box's 24", () => {
  assert.equal(`pnpm@${pin("PNPM_VERSION")}`, JSON.parse(repo("package.json")).packageManager);
  assert.equal(pin("BUN_VERSION"), repo(".bun-version").trim());
  const goMod = /^go (\S+)$/m.exec(readFileSync(new URL("../daemon/go.mod", import.meta.url), "utf8"))?.[1];
  assert.ok(atLeast(parts(pin("GO_VERSION")), parts(goMod)), `Go ${pin("GO_VERSION")} builds the daemon's go ${goMod}`);
  assert.match(pin("NODE22_VERSION") ?? "", /^22\.\d+\.\d+$/);
  assert.match(INSTALL, /ln -sf \/opt\/node22\/bin\/node \/usr\/local\/bin\/node22/, "node22 by name; node stays the box image's");
  assert.match(INSTALL, /case "\$\(node --version\)" in v24\.\*\)/, "the build checks node is still 24");
});

test("Postgres comes with no system cluster, Valkey answers to Redis's names, the build removes the shared snakeoil key, and the checks refuse sudo", () => {
  const packages = INSTALL.match(/^packages\(\) \{\n([^]*?)^\}$/m)?.[1] ?? "";
  assert.ok(packages.indexOf("create_main_cluster = false") < packages.indexOf('"postgresql-$PG_MAJOR"'), "createcluster.conf is set before postgresql-17 is installed");
  for (const name of ['"postgresql-$PG_MAJOR"', '"postgresql-$PG_MAJOR-pgvector"', "valkey-server", "build-essential"]) assert.ok(packages.includes(name), name);
  assert.ok(packages.includes("rm -f /etc/ssl/private/ssl-cert-snakeoil.key"));
  assert.ok(packages.includes("ln -sf /usr/bin/valkey-server /usr/local/bin/redis-server"));
  assert.ok(!/docker|\bop\b|1password/i.test(packages), "no docker and no secret tool");
  const checked = INSTALL.match(/^checked\(\) \{\n([^]*?)^\}$/m)?.[1] ?? "";
  assert.ok(checked.includes('! command -v sudo >/dev/null 2>&1 || { echo "the image has sudo"'));
  assert.match(checked, /^\ttool_uid$/m, "the checks run the tool user's");
  assert.ok(checked.includes('added=$(setid | LC_ALL=C comm -13 "$SETID_BASE" -)'), "and fail on a setuid or setgid file the base did not have");
  assert.ok(checked.includes('[ ! -d "/var/lib/postgresql/$PG_MAJOR/main" ]'), "no system cluster in the image");
});

test("agentrun-dev-services is POSIX shell that serves 127.0.0.1 alone, from the user's own folder, refuses root, and says how to call it", (t) => {
  assert.equal(spawnSync("sh", ["-n", fileURLToPath(dev("agentrun-dev-services"))]).status, 0);
  assert.match(SERVICES, /^set -eu$/m);
  assert.ok(SERVICES.includes("-c listen_addresses=127.0.0.1"), "postgres listens on loopback alone");
  assert.ok(SERVICES.includes("valkey-server --bind 127.0.0.1"), "valkey binds loopback alone");
  assert.ok(SERVICES.includes("dir=${AGENTRUN_DEV_SERVICES_DIR:-${HOME:?HOME is not set}/.agentrun-dev-services}"), "the user's own folder");
  assert.ok(SERVICES.includes("--save '' --appendonly no"), "valkey keeps nothing on disk");
  assert.ok(!SERVICES.includes("shutdown"), "stop ends the valkey this folder's pid file names, never whichever answers on the port");
  assert.ok(SERVICES.includes('[ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" = "$3" ]'), "a pid file is trusted only while its process works in this folder's data folder");
  assert.ok(SERVICES.includes('pg_ours_port() { sed -n 4p "$dir/pg/postmaster.pid" 2>/dev/null; }'), "a running cluster's port comes from its postmaster.pid");
  assert.match(SERVICES, /another server answers on 127\.0\.0\.1:\$pg_port/);
  assert.match(SERVICES, /another server answers on 127\.0\.0\.1:\$redis_port/);
  assert.ok(SERVICES.indexOf("another server answers on 127.0.0.1:$redis_port") < SERVICES.indexOf('"$PG_BIN/pg_ctl" -D "$dir/pg" -l'), "both ports are checked before postgres starts");
  assert.match(SERVICES, /bash_background/, "it says to start them from a process whose daemons outlive the call");
  const start = SERVICES.match(/^start\(\) \{\n([^]*?)^\}$/m)?.[1] ?? "";
  assert.match(start, /^\tlock$/m, "start holds the folder's lock");
  assert.match(SERVICES, /^stop\(\) \{\n\tlock\n/m, "and so does stop");
  assert.match(SERVICES, /-k '\$dir\/run'" start >\/dev\/null 9>&- \|\|/, "postgres never holds the lock");
  assert.match(SERVICES, /--save '' --appendonly no 9>&- \|\|/, "nor valkey");
  assert.match(start, /\tundo\(\) \{\n\t\t\[ "\$pg_start" = 0 \] \|\| stop_pg \|\| true\n\t\t\[ "\$valkey_start" = 0 \] \|\| stop_valkey \|\| true\n\t\}/, "a failed start stops each server it started");
  const trap = start.indexOf(`\n\ttrap '[ "$started" = 1 ] || undo' EXIT\n`);
  assert.ok(trap > 0 && trap < start.indexOf("forget_pg"), "any exit after a server may have started undoes it, set -e's included");
  assert.match(start, /\tlines=\$\(envs\)\n\tprintf '%s\\n' "\$lines" \|\| exit 1\n\tstarted=1\n$/, "and only a start whose lines were written keeps what it started");
  assert.ok(SERVICES.indexOf('case "$dir" in /*) ;; *) dir=$PWD/$dir ;; esac') > 0 && SERVICES.indexOf('case "$dir" in /*) ;; *) dir=$PWD/$dir ;; esac') < SERVICES.indexOf("AGENTRUN_DEV_SERVICES_DIR has a space"), "a relative folder is made absolute before the servers are given paths in it");
  assert.match(start, /\n\tfi\n\tready redis "\$redis_port" 10 && valkey_pid >\/dev\/null \|\|\n/, "a valkey this call reused is waited on as one it started, outside the branch that starts one");
  const home = mkdtempSync(join(tmpdir(), "box-dev-services-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (args, env = {}) => spawnSync("sh", [fileURLToPath(dev("agentrun-dev-services")), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, ...env } });
  const usage = run([]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /usage: agentrun-dev-services start\|stop\|status\|env/);
  assert.deepEqual(run(["env"], { AGENTRUN_DEV_PG_PORT: "15432", AGENTRUN_DEV_REDIS_PORT: "16379" }).stdout.split("\n"), [
    "export DATABASE_URL=postgresql://postgres@127.0.0.1:15432/postgres",
    "export REDIS_URL=redis://127.0.0.1:16379/0",
    "export PGHOST=127.0.0.1 PGPORT=15432 PGUSER=postgres",
    "",
  ]);
  const badPort = run(["env"], { AGENTRUN_DEV_PG_PORT: "54;rm" });
  assert.equal(badPort.status, 2);
  assert.match(badPort.stderr, /are port numbers/);
  const spaced = run(["env"], { AGENTRUN_DEV_SERVICES_DIR: `${home}/a b` });
  assert.equal(spaced.status, 2);
  assert.ok(SERVICES.includes('[ "$(id -u)" != 0 ] || { say "run it as the tool user, not root: PostgreSQL refuses root"; exit 2; }'));
});

/** A process named `name` (a copy of sleep, so /proc/<pid>/comm reads `name`) working in `cwd`, as a server would. */
let decoys = 0;
async function decoy(t, bin, name, cwd) {
  const own = join(bin, String(decoys++));
  mkdirSync(own, { recursive: true });
  copyFileSync(spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim(), join(own, name));
  spawnSync("chmod", ["0755", join(own, name)]);
  const child = spawn(join(own, name), ["300"], { cwd, detached: true, stdio: "ignore" });
  child.unref();
  t.after(() => {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  });
  for (let i = 0; i < 100 && readFileSync(`/proc/${child.pid}/comm`, "utf8").trim() !== name; i++) await new Promise((done) => setTimeout(done, 20));
  assert.equal(readFileSync(`/proc/${child.pid}/comm`, "utf8").trim(), name, "the decoy runs under its name");
  return child.pid;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] !== "Z";
  } catch {
    return false;
  }
};
const gone = async (pid) => {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((done) => setTimeout(done, 20));
  return !alive(pid);
};

test("stop and status act on this folder's servers alone: a stale pid file whose recycled pid another process holds is removed, never signalled", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "box-dev-owned-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".agentrun-dev-services");
  const elsewhere = join(home, "elsewhere");
  for (const sub of ["pg", "run", "valkey"]) mkdirSync(join(dir, sub), { recursive: true });
  mkdirSync(elsewhere);
  writeFileSync(join(dir, "pg/PG_VERSION"), "17\n");
  const bin = join(home, "bin");
  const run = (args) => spawnSync("sh", [fileURLToPath(dev("agentrun-dev-services")), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } });
  const postmaster = (pid, port) => writeFileSync(join(dir, "pg/postmaster.pid"), `${pid}\n${join(dir, "pg")}\n1765000000\n${port}\n${join(dir, "run")}\n127.0.0.1\n`);
  const valkeyPid = (pid, port) => {
    writeFileSync(join(dir, "run/valkey.pid"), `${pid}\n`);
    writeFileSync(join(dir, "run/valkey.port"), `${port}\n`);
  };

  // E: valkey.pid names a pid another valkey-server now holds, one working elsewhere.
  const otherValkey = await decoy(t, bin, "valkey-server", elsewhere);
  valkeyPid(otherValkey, 6379);
  // G: postmaster.pid names a pid a sleep now holds.
  const sleeper = await decoy(t, bin, "sleep", elsewhere);
  postmaster(sleeper, 5432);
  // The stale cluster's socket and lock (port 5432: its pid runs nothing, its data folder is this one's), beside
  // another instance's on 5440, which stay.
  writeFileSync(join(dir, "run/.s.PGSQL.5432"), "");
  writeFileSync(join(dir, "run/.s.PGSQL.5432.lock"), `999999999\n${join(dir, "pg")}\n1765000000\n5432\n${join(dir, "run")}\n`);
  for (const name of [".s.PGSQL.5440", ".s.PGSQL.5440.lock"]) writeFileSync(join(dir, "run", name), "");
  let status = run(["status"]);
  assert.equal(status.status, 1);
  assert.deepEqual(status.stdout.split("\n"), ["postgres: down", "valkey: down", ""], "neither is reported up");
  let stop = run(["stop"]);
  assert.equal(stop.status, 0, stop.stderr);
  assert.match(stop.stderr, /removing a stale postmaster\.pid: its pid is not this folder's postgres/);
  assert.ok(alive(otherValkey), "E: the other valkey-server lives");
  assert.ok(alive(sleeper), "G: the sleep lives");
  assert.ok(!existsSync(join(dir, "pg/postmaster.pid")) && !existsSync(join(dir, "run/valkey.pid")), "the stale files are removed");
  assert.deepEqual([".s.PGSQL.5432", ".s.PGSQL.5432.lock", ".s.PGSQL.5440", ".s.PGSQL.5440.lock"].map((name) => existsSync(join(dir, "run", name))), [false, false, true, true], "with the stale cluster's socket and lock alone");

  // G: postmaster.pid names a pid another postgres now holds, one working in another cluster's folder, and records
  // port 5440, whose socket and lock that live postgres holds: the lock is not this folder's, so both stay.
  const otherPostgres = await decoy(t, bin, "postgres", elsewhere);
  postmaster(otherPostgres, 5440);
  writeFileSync(join(dir, "run/.s.PGSQL.5440.lock"), `${otherPostgres}\n${join(elsewhere, "pg")}\n1765000000\n5440\n${join(dir, "run")}\n`);
  assert.match(run(["status"]).stdout, /^postgres: down$/m);
  assert.equal(run(["stop"]).status, 0);
  assert.ok(alive(otherPostgres), "G: the other postgres lives");
  assert.ok(existsSync(join(dir, "run/.s.PGSQL.5440")) && existsSync(join(dir, "run/.s.PGSQL.5440.lock")), "and keeps its socket and lock, whatever port the stale pid file recorded");
  // Its lock still names that live postgres when the pid file is ours and stale with the same port: nothing goes.
  postmaster(sleeper, 5440);
  writeFileSync(join(dir, "run/.s.PGSQL.5440.lock"), `${otherPostgres}\n${join(dir, "pg")}\n1765000000\n5440\n${join(dir, "run")}\n`);
  assert.equal(run(["stop"]).status, 0);
  assert.ok(existsSync(join(dir, "run/.s.PGSQL.5440.lock")), "a live holder keeps its lock even when it names this folder");

  // This folder's own: each works in its data folder. Reported up on the ports they run on, and those ports are what
  // env prints, whatever the configured ones; stop ends both.
  const ownPostgres = await decoy(t, bin, "postgres", join(dir, "pg"));
  const ownValkey = await decoy(t, bin, "valkey-server", join(dir, "valkey"));
  postmaster(ownPostgres, 15433);
  valkeyPid(ownValkey, 16380);
  status = run(["status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(status.stdout.split("\n"), ["postgres: up on 127.0.0.1:15433", "valkey: up on 127.0.0.1:16380", ""]);
  assert.deepEqual(run(["env"]).stdout.split("\n"), [
    "export DATABASE_URL=postgresql://postgres@127.0.0.1:15433/postgres",
    "export REDIS_URL=redis://127.0.0.1:16380/0",
    "export PGHOST=127.0.0.1 PGPORT=15433 PGUSER=postgres",
    "",
  ]);
  // stop waits its turn: a start or stop holding the folder's lock is waited for.
  const holder = spawn("flock", [join(dir, "run/lock"), "sleep", "1"], { stdio: "ignore" });
  await new Promise((done) => setTimeout(done, 200));
  const began = Date.now();
  stop = await new Promise((done) => {
    const child = spawn("sh", [fileURLToPath(dev("agentrun-dev-services")), "stop"], { env: { PATH: process.env.PATH, HOME: home } });
    child.on("close", (status) => done({ status }));
  });
  assert.equal(stop.status, 0);
  assert.ok(Date.now() - began >= 600, `stop waited for the lock (${Date.now() - began} ms)`);
  await new Promise((done) => (holder.exitCode === null ? holder.on("close", done) : done()));
  assert.ok((await gone(ownPostgres)) && (await gone(ownValkey)), "stop ends this folder's servers");
  assert.ok(alive(otherValkey) && alive(sleeper) && alive(otherPostgres), "and no one else's");
});

test("op is a shim, never the 1Password CLI: its first call downloads the pinned release from 1Password's host into the user's home, and runs nothing whose sha256 is not the pinned one", (t) => {
  const OP = read("op");
  assert.equal(spawnSync("sh", ["-n", fileURLToPath(dev("op"))]).status, 0);
  assert.match(OP, /^#!\/bin\/sh\n/);
  assert.deepEqual([...OP.matchAll(/https?:\/\/[^\s"']+/g)].map((match) => match[0]), ["https://cache.agilebits.com/dist/1P/op2/pkg/v${OP_VERSION}/op_linux_${arch}_v${OP_VERSION}.zip"]);
  assert.ok(OP.includes('dir="${HOME:?HOME is not set}/.local/share/agentrun-op/v$OP_VERSION"'), "the user's own folder");
  assert.ok(INSTALL.includes('install -m 0755 -o root -g root "$here/op" "$OP_SHIM"'), "the image installs the shim");
  assert.ok(!/cache\.agilebits\.com/.test(INSTALL), "the build never downloads the CLI");
  const pinned = (name) => new RegExp(`^${name}=(\\S+)$`, "m").exec(OP)?.[1];
  const sums = [pinned("OP_SHA256_AMD64"), pinned("OP_SHA256_ARM64")];
  for (const sum of sums) assert.match(sum ?? "", /^([0-9a-f]{64}|TODO-pin)$/);
  // A curl that answers anything at all: what it wrote is never run unless its sha256 is the pinned one.
  const home = mkdtempSync(join(tmpdir(), "box-dev-op-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "curl"), '#!/bin/sh\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out=$2; shift; done\nprintf "not the CLI" > "$out"\n', { mode: 0o755 });
  writeFileSync(join(home, "unzip"), "#!/bin/sh\necho unzip ran >&2\nexit 99\n", { mode: 0o755 });
  const ran = spawnSync("sh", [fileURLToPath(dev("op")), "--version"], { encoding: "utf8", env: { PATH: `${home}:${process.env.PATH}`, HOME: home, TMPDIR: home } });
  assert.equal(ran.status, 1, ran.stderr);
  assert.doesNotMatch(ran.stderr, /unzip ran/, "nothing unpacked");
  if (pinned("OP_VERSION") === "TODO-pin" || sums.includes("TODO-pin")) assert.match(ran.stderr, /not pinned in this image yet, so nothing is downloaded/);
  else assert.match(ran.stderr, /the download reads sha256 [0-9a-f]{64}, not the pinned [0-9a-f]{64}, so it was removed and nothing runs/);
  assert.equal(spawnSync("sh", ["-c", `ls -A "${home}" | grep -v '^curl$' | grep -v '^unzip$' | grep -v '^\\.local$' || true`], { encoding: "utf8" }).stdout, "", "no download is left behind");
  assert.equal(spawnSync("sh", ["-c", `find "${home}" -name op -type f`], { encoding: "utf8" }).stdout, "", "and no op is installed");
});

test("stop stops valkey even when postgres does not end, exits 1, and names the one that did not; AGENTRUN_DEV_STOP_SECONDS reads as decimal", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "box-dev-stop-both-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".agentrun-dev-services");
  for (const sub of ["pg", "run", "valkey"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "pg/PG_VERSION"), "17\n");
  const ownPostgres = await decoy(t, join(home, "bin"), "postgres", join(dir, "pg"));
  const ownValkey = await decoy(t, join(home, "bin"), "valkey-server", join(dir, "valkey"));
  writeFileSync(join(dir, "pg/postmaster.pid"), `${ownPostgres}\n${join(dir, "pg")}\n1765000000\n5432\n`);
  writeFileSync(join(dir, "run/valkey.pid"), `${ownValkey}\n`);
  writeFileSync(join(dir, "run/valkey.port"), "6379\n");
  // A postmaster that cannot end: stopped, so the INT waits until AGENTRUN_DEV_STOP_SECONDS runs out.
  process.kill(ownPostgres, "SIGSTOP");
  const stop = await new Promise((done) => {
    const child = spawn("sh", [fileURLToPath(dev("agentrun-dev-services")), "stop"], { env: { PATH: process.env.PATH, HOME: home, AGENTRUN_DEV_STOP_SECONDS: "08" } });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => done({ status, stderr }));
  });
  assert.equal(stop.status, 1, stop.stderr);
  assert.match(stop.stderr, new RegExp(`postgres \\(${ownPostgres}\\) did not end within 8 s of INT`));
  assert.ok(await gone(ownValkey), "valkey is stopped all the same");
  assert.ok(alive(ownPostgres), "the stopped postmaster is still there, for the caller to see");
});

test("op downloads nothing while its pins read TODO-pin: no unpinned fallback, not one request", (t) => {
  const home = mkdtempSync(join(tmpdir(), "box-dev-op-todo-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const shim = join(home, "op");
  writeFileSync(shim, read("op").replace(/^(OP_SHA256_(?:AMD64|ARM64))=\S+$/gm, "$1=TODO-pin"), { mode: 0o755 });
  writeFileSync(join(home, "curl"), `#!/bin/sh\necho "$*" >> "${home}/curl.log"\nexit 1\n`, { mode: 0o755 });
  const ran = spawnSync("sh", [shim, "--version"], { encoding: "utf8", env: { PATH: `${home}:${process.env.PATH}`, HOME: home, TMPDIR: home } });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /not pinned in this image yet, so nothing is downloaded/);
  assert.ok(!existsSync(join(home, "curl.log")), "curl never ran");
});

test("the dev image installs no way to root: no sudo or its kin from apt, no setuid or setgid bit set, and what the build brings with one loses it", () => {
  const apt = [...INSTALL.matchAll(/apt-get install ([^\n]*)/g)].flatMap((match) => match[1].split(/\s+/));
  assert.ok(apt.includes("build-essential"), "the apt lists are read");
  for (const name of ["sudo", "doas", "opendoas", "pkexec", "polkitd", "policykit-1", "gosu", "su-exec"]) assert.ok(!apt.includes(name), `apt installs no ${name}`);
  for (const [file, text] of [["Dockerfile", DOCKERFILE], ["install-dev.sh", INSTALL]]) {
    assert.doesNotMatch(text, /chmod\s+(?:-\S+\s+)*(?:[ugoa]*\+[rwxXt]*s|[0-7]?[4-7][0-7]{3}\b)/, `${file} sets no setuid or setgid bit`);
    assert.doesNotMatch(text.split("\n").filter((line) => !line.includes('|| { echo "the image has a sudoers file"')).join("\n"), /\bsudoers\b/, `${file} writes no sudoers`);
  }
  assert.doesNotMatch(DOCKERFILE, /^USER\b/m, "the user is the box image's: computerd runs every tool as agentrun-tool");
  assert.match(INSTALL, /^"\"\) packages; .*; services; setid_stripped; checked ;;$/m, "the build strips what it brought, then checks");
  assert.match(INSTALL, /^setid_stripped\(\) \{\n\tsetid \| LC_ALL=C comm -13 "\$SETID_BASE" - \| while IFS= read -r file; do chmod ug-s "\$file"; done\n\}$/m);
});

test("the build's tool-user check passes 2510:2510 alone, read from the passwd it is given", (t) => {
  const home = mkdtempSync(join(tmpdir(), "box-dev-uid-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // id and dpkg that read a passwd of the test's own: the check is run as the build runs it, against these entries.
  writeFileSync(join(home, "id"), '#!/bin/sh\nfield=3; [ "$1" = -g ] && field=4\nawk -F: -v u="$2" -v f="$field" \'$1 == u { print $f; found = 1 } END { exit !found }\' "$FAKE_PASSWD"\n', { mode: 0o755 });
  writeFileSync(join(home, "dpkg"), "#!/bin/sh\necho amd64\n", { mode: 0o755 });
  const check = (entry) => {
    writeFileSync(join(home, "passwd"), `root:x:0:0:root:/root:/bin/sh\n${entry}`);
    return spawnSync("sh", [fileURLToPath(dev("install-dev.sh")), "tool_uid"], { encoding: "utf8", env: { PATH: `${home}:${process.env.PATH}`, FAKE_PASSWD: join(home, "passwd") } });
  };
  const ok = check("agentrun-tool:x:2510:2510::/tmp:/bin/sh\n");
  assert.equal(ok.status, 0, ok.stderr);
  for (const entry of ["agentrun-tool:x:0:0::/tmp:/bin/sh\n", "agentrun-tool:x:1000:1000::/tmp:/bin/sh\n", "agentrun-tool:x:2510:0::/tmp:/bin/sh\n", ""]) {
    const refused = check(entry);
    assert.equal(refused.status, 1, entry);
    assert.match(refused.stderr, /agentrun-tool is not 2510:2510/, entry);
  }
});

test("release.yml's box job builds box/dev FROM the box image it published for this tag, after the template, publicly", () => {
  const workflow = parse(repo(".github/workflows/release.yml"));
  const job = workflow.jobs.box;
  assert.equal(workflow.jobs["box-dev"], undefined, "one job, under the box group: no second job the watchdog does not know or the group does not order");
  assert.equal(job.env.DEV_IMAGE, "ghcr.io/parcha-ai/agentrun-box-dev");
  const at = (find) => job.steps.findIndex(find);
  const build = job.steps.find((step) => step.uses?.startsWith("docker/build-push-action@") && step.with.context === "packages/computer/box/dev");
  assert.deepEqual([build.with.file, build.with["build-args"], build.with.platforms], ["packages/computer/box/dev/Dockerfile", "BOX_IMAGE=${{ env.IMAGE }}:${{ steps.recipe.outputs.hash }}", "linux/amd64"]);
  assert.equal(build.if, "steps.dev-published.outputs.published != 'true'");
  assert.match(job.steps.find((step) => step.id === "dev-recipe").run, /devRecipeHash/);
  const template = at((step) => step.run?.includes("build-e2b.mjs"));
  assert.ok(template < at((step) => step.id === "dev-recipe"), "a failed dev build leaves the box image and its template published");
  assert.ok(at((step) => step === build) < at((step) => step.run?.includes('node scripts/ghcr-published.mjs "$DEV_REF"')), "a private dev package fails the job, saying so");
});

test("licenses.json lists each pinned tool at install-dev.sh's version", () => {
  const { tools } = JSON.parse(read("licenses.json"));
  const version = (name) => tools.find((tool) => tool.name === name)?.version;
  assert.equal(version("Go"), pin("GO_VERSION"));
  assert.equal(version("Node.js"), pin("NODE22_VERSION"));
  assert.equal(version("bun"), pin("BUN_VERSION"));
  assert.equal(version("uv"), pin("UV_VERSION"));
  assert.equal(version("pnpm"), pin("PNPM_VERSION"));
  for (const name of ["PostgreSQL", "pgvector", "Valkey"]) assert.ok(version(name), name);
  const op = /^OP_VERSION=(\S+)$/m.exec(read("op"))?.[1];
  assert.ok(version("1Password CLI (op)").startsWith(`${op} `), "the op shim's pinned version, never in the image");
  for (const tool of tools) assert.ok(tool.license && tool.source, tool.name);
});
