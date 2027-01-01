// The dev box image (box/dev/Dockerfile, which runs box/dev/install-dev.sh on the box image, published by release.yml's
// box job), read as text: no network and no docker (test/docker/box-dev.docker.test.mjs runs it). It is built FROM
// the box image the box job published, its tag covers the box recipe's hash, every release download is pinned by
// sha256 (pnpm's by sha512) at the versions this repository builds with, and agentrun-dev-services serves 127.0.0.1
// alone, as a user that is not root.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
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
    "ENV GH_TELEMETRY=false",
    "COPY install-dev.sh /tmp/agentrun-box-dev/install-dev.sh",
    "COPY agentrun-dev-services /tmp/agentrun-box-dev/agentrun-dev-services",
    "RUN sh /tmp/agentrun-box-dev/install-dev.sh && rm -rf /tmp/agentrun-box-dev",
  ]);
  assert.deepEqual([...DEV_RECIPE], ["dev/Dockerfile", "dev/install-dev.sh", "dev/agentrun-dev-services"], "a change to any of them is a new dev image");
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
    "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz",
  ]);
  for (const name of ["GO", "NODE22", "BUN", "UV", "GH"]) for (const arch of ["AMD64", "ARM64"]) assert.match(pin(`${name}_SHA256_${arch}`) ?? "", /^[0-9a-f]{64}$/, `${name} ${arch}`);
  assert.match(pin("PNPM_SHA512") ?? "", /^[0-9a-f]{128}$/);
  assert.equal(INSTALL.match(/\bfetch "https/g)?.length, 6, "every download goes through fetch");
  assert.equal(INSTALL.match(/\| sh\b|\| bash\b/g), null, "no script piped into a shell");
  assert.match(INSTALL, /^""\) packages; go_release; node22_release; bun_release; uv_release; pnpm_release; image_env; gh_release; services; setid_stripped; checked ;;$/m, "the whole build, in order");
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
  for (const name of ["tmux", "iproute2", "strace"]) assert.match(packages, new RegExp(`apt-get install [^\\n]* ${name}\\b`), `${name}, which terminal tests need and a tool has no root to install`);
  assert.ok(packages.includes("rm -f /etc/ssl/private/ssl-cert-snakeoil.key"));
  assert.ok(packages.includes("ln -sf /usr/bin/valkey-server /usr/local/bin/redis-server"));
  assert.ok(!/docker|\bop\b|1password/i.test(packages), "no docker and no secret tool");
  const checked = INSTALL.match(/^checked\(\) \{\n([^]*?)^\}$/m)?.[1] ?? "";
  assert.ok(checked.includes('! command -v sudo >/dev/null 2>&1 || { echo "the image has sudo"'));
  assert.match(checked, /^\ttool_uid$/m, "the checks run the tool user's");
  for (const name of ["tmux", "ip", "strace"]) assert.match(checked, new RegExp(`^\\tfor x in [^\\n]* ${name} [^\\n]*; do$`, "m"), `and look for ${name}`);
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

// The op shim's rows run a copy of the shim whose pins are swapped for fixtures': the sums of zips built here, and a
// throwaway ed25519 key that signed the two fake op binaries below (its private half was never kept). Its curl serves
// those zips by the URL's file name from a folder, or fails as a closed-egress box's curl does, and logs every request.
// No row reads the network. The rows that unpack need unzip, and the ones that check a signature need gpgv.
const OP_TEST_KEY = "mDMEayRy1hYJKwYBBAHaRw8BAQdAbcLjJDdtOrI3k7LH6+ICVVPo+LFZ5mgynv+k8EP4ece0EG9wIHNoaW0gdGVzdCBrZXmIkwQTFgoAOxYhBMhZ5TN+z3haACeT4Nx78nSGA+WFBQJrJHLWAhsDBQsJCAcCAiICBhUKCQgLAgQWAgMBAh4HAheAAAoJENx78nSGA+WFHaQA/3kDSrC76zzWXHj+nHoASyB5Yi1j7AqdUK+Q5zsRrht3AQDJa98bBCqoVTdjPfcpbaT0h2wVVOpGIK/Y3ffFZqLlBA==";
const OP_TEST_FINGERPRINT = "C859E5337ECF785A002793E0DC7BF2748603E585";
const OP_FAKE = {
  amd64: { op: '#!/bin/sh\necho "fake op amd64: $*"\n', sig: "iHUEABYKAB0WIQTIWeUzfs94WgAnk+Dce/J0hgPlhQUCayRy1wAKCRDce/J0hgPlhXY0AP91asFXXdpMdkUcEsbDUzT/8MWj9Y8ec2Xwqxee6wjfsAD+M865Jv2cbzauTgt/n0S1akGAnp9170uTkEwU7dzkiQI=" },
  arm64: { op: '#!/bin/sh\necho "fake op arm64: $*"\n', sig: "iHUEABYKAB0WIQTIWeUzfs94WgAnk+Dce/J0hgPlhQUCayRy1wAKCRDce/J0hgPlhVEMAP9ZRvlcMeDTT+Tzobchn0F3sgA5zDeTJ06+QxCrile9pAD/eOnrkord4ecOwXke9Uzb+czSWI2ZZFF7yN0Mb5zpvAs=" },
};
// Two more throwaway keys, each with its signature of the amd64 fake op, for which gpgv exits 0 and names the key in
// VALIDSIG all the same: one that expired on 2024-01-02 (it signed on 2024-01-01), and one revoked after it signed.
const OP_EXPIRED = {
  key: "mDMEZZIAgBYJKwYBBAHaRw8BAQdAbEYOGfrWpeEwmmRgiuuEvgUESTjnbufluAPFgi6l55K0GG9wIHNoaW0gZXhwaXJlZCB0ZXN0IGtleYiZBBMWCgBBFiEEyfLVVVKRwKzUU2cDAkLyyNZXFv8FAmWSAIACGwMFCQABUYAFCwkIBwICIgIGFQoJCAsCBBYCAwECHgcCF4AACgkQAkLyyNZXFv9VxQEA3fwa1R6VbFDaKMwbBrn6G9xtgySwhO0MY42urFko9MUA/RyFiMnSEUVhziIQxtgyISQ1/KVRymAkL947+toYyAgB",
  fingerprint: "C9F2D5555291C0ACD45367030242F2C8D65716FF",
  sig: "iHUEABYKAB0WIQTJ8tVVUpHArNRTZwMCQvLI1lcW/wUCZZKpQAAKCRACQvLI1lcW/200AP9K/uz4JbA6yfDmq9uhorHij06zdGZrU8kv2VyIJZkt8gD/dehxAzLgDFAo9R4F6Tl8ukCjkNKdHI7lXgqFh7+hVAM=",
};
const OP_REVOKED = {
  key: "mDMEayR+6BYJKwYBBAHaRw8BAQdANFjZxWY1f7296t0qHzWuVwnXsGqllXs59TaHGiJyVUiIeAQgFgoAIBYhBAELgwLfqkf5yktcaNSEHQlj8PXsBQJrJH7oAh0AAAoJENSEHQlj8PXs5r0A/RZq4gA/vJy6sakNx8waGw82uKhSPnCO0wtDxOWAw3qbAQDt3JFcBlRrzZiVKM+UXW8oPBpFEIYL4BhRY2EL0hCRC7QYb3Agc2hpbSByZXZva2VkIHRlc3Qga2V5iJMEExYKADsWIQQBC4MC36pH+cpLXGjUhB0JY/D17AUCayR+6AIbAwULCQgHAgIiAgYVCgkICwIEFgIDAQIeBwIXgAAKCRDUhB0JY/D17OPFAQDUYgDfXrh98ew3rdhwEytX3OpqsV9+LFs6fmuko6qpdAEAjPyz7BR1B+w9Pp0fqK7ZfRa3qu72qR59SoruKG+Nqw4=",
  fingerprint: "010B8302DFAA47F9CA4B5C68D4841D0963F0F5EC",
  sig: "iHUEABYKAB0WIQQBC4MC36pH+cpLXGjUhB0JY/D17AUCayR+6AAKCRDUhB0JY/D17P9sAQDEbJwEI09Jr2oYTRY2d4jkd9VG/BbQjqiuv5QKFWQtYAEArnw3vIObgtLrsQDeo6qe4jFzcabb62xfpv5VZOgA5Qk=",
};
// The shim is the box image's (box/op), which the dev image is built FROM.
const shim = new URL("../box/op", import.meta.url);
const OP = readFileSync(shim, "utf8");
const BOX_INSTALL = readFileSync(new URL("../box/install.sh", import.meta.url), "utf8").replace(/\\\n\s*/g, " ");
const OP_VERSION = /^OP_VERSION=(\S+)$/m.exec(OP)?.[1];
const has = (name) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0;
const NEEDS = { unzip: !has("unzip") && "needs unzip", gpgv: !has("unzip") ? "needs unzip" : !has("gpgv") && "needs gpgv" };
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** A zip of the files given, stored (no compression), as unzip reads it. */
function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const body = Buffer.from(data);
    const file = Buffer.from(name);
    const crc = crc32(body);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(33, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(body.length, 22);
    head.writeUInt16LE(file.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(33, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(body.length, 24);
    entry.writeUInt16LE(file.length, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(head, file, body);
    central.push(entry, file);
    offset += head.length + file.length + body.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(central.reduce((size, part) => size + part.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

/**
 * A home, a served folder and a shim pinned to the fixtures: each arch's zip of its fake op and op.sig, pinned by the
 * zip's and the op's sum. `serve` replaces what is served for an arch (a tampered zip); `key: "1password"` keeps the
 * shim's own key and fingerprint, so the test key's signature is another key's; `key: OP_EXPIRED` or `OP_REVOKED`
 * embeds that key and pins its fingerprint, with its signature in the amd64 zip; `fingerprint` pins another.
 */
function opFixture(t, { serve = {}, binSum = {}, key = { key: OP_TEST_KEY, fingerprint: OP_TEST_FINGERPRINT }, fingerprint } = {}) {
  const root = mkdtempSync(join(tmpdir(), "box-dev-op-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [bin, home, served] = ["bin", "home", "served"].map((name) => join(root, name));
  for (const folder of [bin, home, served]) mkdirSync(folder);
  let shim = OP;
  for (const [arch, fake] of Object.entries(OP_FAKE)) {
    const pinned = zip({ op: fake.op, "op.sig": Buffer.from(arch === "amd64" && key.sig !== undefined ? key.sig : fake.sig, "base64") });
    writeFileSync(join(served, `op_linux_${arch}_v${OP_VERSION}.zip`), serve[arch] ?? pinned);
    const ARCH = arch.toUpperCase();
    shim = shim.replace(new RegExp(`^OP_ZIP_SHA256_${ARCH}=\\S+$`, "m"), `OP_ZIP_SHA256_${ARCH}=${sha256(pinned)}`);
    shim = shim.replace(new RegExp(`^OP_SHA256_${ARCH}=\\S+$`, "m"), `OP_SHA256_${ARCH}=${binSum[arch] ?? sha256(fake.op)}`);
  }
  if (key !== "1password") {
    shim = shim.replace(/^OP_KEY_FINGERPRINT=\S+$/m, `OP_KEY_FINGERPRINT=${fingerprint ?? key.fingerprint}`).replace(/<<'KEY'\n[^]*?\nKEY\n/, `<<'KEY'\n${key.key}\nKEY\n`);
    shim = shim.replace(/^OP_KEY_SHA256=\S+$/m, `OP_KEY_SHA256=${sha256(Buffer.from(key.key, "base64"))}`);
  }
  writeFileSync(join(root, "op"), shim, { mode: 0o755 });
  const log = join(root, "curl.log");
  // OP_TEST_DELAY holds a call's download back that many seconds; OP_TEST_BARRIER=N holds each download until N calls
  // have reached theirs, so that many calls race through what follows it.
  writeFileSync(join(bin, "curl"), `#!/bin/sh\nfor arg; do url=$arg; done\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out=$2; shift; done\necho "$url" >>"${log}"\n[ -z "$OP_TEST_DELAY" ] || sleep "$OP_TEST_DELAY"\nif [ -n "$OP_TEST_BARRIER" ]; then mkdir -p "${root}/barrier"; : >"${root}/barrier/$$"; i=0; while [ "$(ls "${root}/barrier" | wc -l)" -lt "$OP_TEST_BARRIER" ] && [ $i -lt 500 ]; do sleep 0.01; i=$((i + 1)); done; fi\nfile="${served}/\${url##*/}"\n[ -f "$file" ] || { echo "curl: (6) Could not resolve host: \${url#https://}" >&2; exit 6; }\ncp "$file" "$out"\n`, { mode: 0o755 });
  const run = ({ machine = "x86_64", path = `${bin}:${process.env.PATH}`, env = {} } = {}) => {
    writeFileSync(join(bin, "uname"), `#!/bin/sh\necho ${machine}\n`, { mode: 0o755 });
    return spawnSync("/bin/sh", [join(root, "op"), "--version"], { encoding: "utf8", env: { PATH: path, HOME: home, TMPDIR: root, ...env } });
  };
  const start = (env = {}) =>
    new Promise((done) => {
      const child = spawn("/bin/sh", [join(root, "op"), "--version"], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: root, ...env } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("close", (status) => done({ status, stdout, stderr }));
    });
  writeFileSync(join(bin, "uname"), "#!/bin/sh\necho x86_64\n", { mode: 0o755 });
  const requests = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const left = () => spawnSync("/bin/sh", ["-c", `ls -A "${root}" | grep '^agentrun-op\\.' || true`], { encoding: "utf8" }).stdout;
  return { root, bin, home, served, run, start, requests, left, cache: join(home, `.local/share/agentrun-op/v${OP_VERSION}`) };
}
const url = (arch) => `https://cache.agilebits.com/dist/1P/op2/pkg/v${OP_VERSION}/op_linux_${arch}_v${OP_VERSION}.zip`;

test("op is a shim, never the 1Password CLI: its one download is 1Password's own, pinned by the zip's and the binary's sha256 and by 1Password's key", () => {
  assert.equal(spawnSync("sh", ["-n", fileURLToPath(shim)]).status, 0);
  assert.match(OP, /^#!\/bin\/sh\n/);
  const code = OP.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  assert.deepEqual([...code.matchAll(/https?:\/\/[^\s"']+/g)].map((match) => match[0]), ["https://cache.agilebits.com/dist/1P/op2/pkg/v${OP_VERSION}/op_linux_${arch}_v${OP_VERSION}.zip"]);
  assert.ok(OP.includes('dir="${HOME:?HOME is not set}/.local/share/agentrun-op/v$OP_VERSION"'), "the user's own folder");
  assert.ok(BOX_INSTALL.includes('install -m 0755 -o root -g root "$here/op" "$OP_SHIM"'), "the box image installs the shim");
  assert.ok(!/cache\.agilebits\.com/.test(INSTALL) && !/cache\.agilebits\.com/.test(BOX_INSTALL), "neither build downloads the CLI");
  const pinned = (name) => new RegExp(`^${name}=(\\S+)$`, "m").exec(OP)?.[1];
  for (const name of ["OP_ZIP_SHA256_AMD64", "OP_ZIP_SHA256_ARM64", "OP_SHA256_AMD64", "OP_SHA256_ARM64"]) assert.match(pinned(name) ?? "", /^[0-9a-f]{64}$/, name);
  assert.equal(pinned("OP_KEY_FINGERPRINT"), "3FEF9748469ADBE15DA7CA80AC2D62742012EA22", "1Password's code-signing key");
  assert.ok(/apt-get install [^\n]* gpgv\b/.test(INSTALL) && /for x in [^\n]* gpgv /.test(INSTALL), "the image installs gpgv and checks it is there");
  assert.ok(/apt-get install [^\n]* unzip gpgv\b/.test(BOX_INSTALL) && /\/usr\/bin\/unzip \/usr\/bin\/gpgv "\$OP_SHIM"/.test(BOX_INSTALL), "and so does the box image, with unzip, before the shim");
});

test("op's embedded key decodes to its pinned sha256, and its v4 fingerprint is 1Password's 3FEF9748469ADBE15DA7CA80AC2D62742012EA22", () => {
  const key = Buffer.from(/<<'KEY'\n([^]*?)\nKEY\n/.exec(OP)[1], "base64");
  assert.equal(sha256(key), /^OP_KEY_SHA256=(\S+)$/m.exec(OP)[1], "the decoded key is the one the shim pins");
  // An old-format public-key packet with a two-byte length (0x99): its v4 fingerprint is the SHA-1 of the packet itself.
  assert.equal(key[0], 0x99, "a public-key packet");
  assert.equal(key[3], 4, "a v4 key");
  const fingerprint = createHash("sha1").update(key.subarray(0, 3 + key.readUInt16BE(1))).digest("hex").toUpperCase();
  assert.equal(fingerprint, "3FEF9748469ADBE15DA7CA80AC2D62742012EA22");
  assert.equal(fingerprint, /^OP_KEY_FINGERPRINT=(\S+)$/m.exec(OP)[1]);
});

test("op's embedded key is 1Password's code-signing key, the one its fingerprint pin names", { skip: !has("gpg") && "needs gpg" }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "box-dev-op-key-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "key.gpg"), Buffer.from(/<<'KEY'\n([^]*?)\nKEY\n/.exec(OP)[1], "base64"));
  const shown = spawnSync("gpg", ["--homedir", home, "--batch", "--quiet", "--show-keys", "--with-colons", join(home, "key.gpg")], { encoding: "utf8" });
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual(shown.stdout.split("\n").filter((line) => line.startsWith("fpr:")).map((line) => line.split(":")[9]), [/^OP_KEY_FINGERPRINT=(\S+)$/m.exec(OP)[1]]);
});

test("op runs nothing from a tampered zip: the sum is checked before anything is unpacked, the download is removed and nothing is cached", { skip: NEEDS.unzip }, (t) => {
  const evil = zip({ op: '#!/bin/sh\necho "tampered op ran"\n', "op.sig": Buffer.from(OP_FAKE.amd64.sig, "base64") });
  const fx = opFixture(t, { serve: { amd64: evil } });
  writeFileSync(join(fx.bin, "unzip"), `#!/bin/sh\necho unzip ran >>"${fx.root}/unzip.log"\nexit 99\n`, { mode: 0o755 });
  const ran = fx.run();
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, new RegExp(`the download reads sha256 ${sha256(evil)}, not the pinned [0-9a-f]{64}, so it was removed and nothing runs`));
  assert.doesNotMatch(ran.stdout, /op ran|fake op/, "nothing ran");
  assert.ok(!existsSync(join(fx.root, "unzip.log")), "nothing was unpacked");
  assert.equal(fx.left(), "", "no download is left behind");
  assert.ok(!existsSync(fx.cache), "and nothing is cached");
});

test("op runs nothing whose binary is not the pinned one, or whose signature is not 1Password's key's", { skip: NEEDS.gpgv }, (t) => {
  // The zip is the pinned one, its op is not.
  const wrongBin = opFixture(t, { binSum: { amd64: "0".repeat(64) } });
  let ran = wrongBin.run();
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, new RegExp(`the op in the download reads sha256 ${sha256(OP_FAKE.amd64.op)}, not the pinned 0{64}, so it was removed and nothing runs`));
  assert.ok(!existsSync(wrongBin.cache) && wrongBin.left() === "" && !ran.stdout.includes("fake op"));
  // Every sum pinned, but the shim's key is 1Password's: the test key's signature is refused.
  const otherKey = opFixture(t, { key: "1password" });
  ran = otherKey.run();
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /op\.sig is not a good signature by 1Password's code-signing key \(3FEF9748469ADBE15DA7CA80AC2D62742012EA22\) \(gpgv says ERRSIG\), so the download was removed and nothing runs/);
  assert.ok(!existsSync(otherKey.cache) && otherKey.left() === "" && !ran.stdout.includes("fake op"));
});

test("op caches after one verified download: later calls run the cached binary without a request; a cached binary that changed, or a link or folder at its path, is replaced by a download checked again", { skip: NEEDS.gpgv }, (t) => {
  const fx = opFixture(t);
  let ran = fx.run();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, "fake op amd64: --version\n");
  assert.match(ran.stderr, /installing the 1Password CLI v[\d.]+ for this user/);
  assert.equal(readFileSync(join(fx.cache, "op.verified"), "utf8"), stampOf("gpg"), "the stamp, written after the checks");
  assert.equal(fx.left(), "");
  for (let i = 0; i < 2; i++) {
    ran = fx.run();
    assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, "fake op amd64: --version\n", ""], "from the cache, saying nothing");
  }
  assert.deepEqual(fx.requests(), [url("amd64")], "one download");
  writeFileSync(join(fx.cache, "op"), '#!/bin/sh\necho "swapped op ran"\n', { mode: 0o755 });
  ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  assert.deepEqual(fx.requests(), [url("amd64"), url("amd64")], "a cached op whose size is not the stamp's is downloaded again");
  // A link at op's path runs nothing through it, even to a copy of the verified op: it is replaced by a fresh download.
  const elsewhere = join(fx.root, "elsewhere");
  mkdirSync(elsewhere);
  copyFileSync(join(fx.cache, "op"), join(elsewhere, "op"));
  rmSync(join(fx.cache, "op"));
  symlinkSync(join(elsewhere, "op"), join(fx.cache, "op"));
  ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  assert.equal(fx.requests().length, 3, "the link is downloaded over");
  assert.ok(lstatSync(join(fx.cache, "op")).isFile(), "op is a regular file again");
  // A folder at op's path (where a call would exit 126 forever) is removed, and op downloaded and checked again.
  rmSync(join(fx.cache, "op"));
  mkdirSync(join(fx.cache, "op", "inside"), { recursive: true });
  ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  assert.equal(fx.requests().length, 4);
  assert.ok(lstatSync(join(fx.cache, "op")).isFile(), "the folder is gone, op is a regular file");
  assert.ok(existsSync(join(elsewhere, "op")), "and nothing outside the cache was touched");
});

/** The stamp of the amd64 fake op, after the check KIND (gpg, or sha256 where gpgv was missing). */
const stampOf = (kind) => `${kind} ${sha256(OP_FAKE.amd64.op)} ${OP_FAKE.amd64.op.length}\n`;
const cacheEntries = (fx) => (existsSync(fx.cache) ? spawnSync("ls", ["-A", fx.cache], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean) : []);
/** A PATH of the commands the shim and the fake curl use, and no gpgv; `with` adds commands, `without` takes some out. */
function noGpgv(fx, { name = "only", with: more = [], without = [] } = {}) {
  const only = join(fx.root, name);
  if (existsSync(only)) return only;
  mkdirSync(only);
  const names = ["cat", "cp", "wc", "tr", "base64", "sha256sum", "cut", "mktemp", "rm", "mkdir", "chmod", "mv", "grep", "unzip", "find", "id", "sed", "head", "stat", ...more];
  for (const name of names.filter((name) => !without.includes(name))) symlinkSync(spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim(), join(only, name));
  for (const name of ["curl", "uname"]) symlinkSync(join(fx.bin, name), join(only, name));
  return only;
}

/** The cache is whole and verified: op a regular file with the pinned fake's sum, the stamp a regular file naming it, and
 * no staged or set-aside entry left beside them. */
function verifiedCache(fx) {
  const op = join(fx.cache, "op");
  assert.ok(lstatSync(op).isFile(), "op is a regular file");
  assert.equal(sha256(readFileSync(op)), sha256(OP_FAKE.amd64.op), "op is the verified binary");
  assert.ok(lstatSync(join(fx.cache, "op.verified")).isFile(), "the stamp is a regular file");
  assert.equal(readFileSync(join(fx.cache, "op.verified"), "utf8"), stampOf("gpg"));
  assert.deepEqual(readFileSync(join(fx.cache, "op.sig")), Buffer.from(OP_FAKE.amd64.sig, "base64"), "op.sig is kept beside op");
  assert.deepEqual(cacheEntries(fx), ["op", "op.sig", "op.verified"], "nothing staged or set aside is left");
}

/** Every file under `root` as latin1 text, by path. */
function filesIn(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) out.push([path, readFileSync(path).toString("latin1")]);
    }
  };
  walk(root);
  return out;
}

test("op signs in from the environment alone: a run's OP_SERVICE_ACCOUNT_TOKEN, through the first call's download and a cached call, lands in no file of the box (home, cache, scratch)", { skip: NEEDS.gpgv }, (t) => {
  const fx = opFixture(t);
  const token = `ops_${createHash("sha256").update(String(Math.random())).digest("base64url")}`;
  const forms = [token, Buffer.from(token).toString("base64"), Buffer.from(token).toString("hex")];
  for (const call of ["first", "cached"]) {
    const ran = fx.run({ env: { OP_SERVICE_ACCOUNT_TOKEN: token } });
    assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], `${call}: ${ran.stderr}`);
    for (const form of forms) assert.ok(!ran.stderr.includes(form), `${call}: op's words hold the token`);
    for (const [path, text] of filesIn(fx.root)) for (const form of forms) assert.ok(!text.includes(form), `${call}: ${path} holds the token`);
  }
  verifiedCache(fx);
});

test("op's calls racing to repair a folder or a link at op's path each run the verified binary, and the cache ends whole", { skip: NEEDS.gpgv }, async (t) => {
  for (const kind of ["folder", "link"]) {
    const fx = opFixture(t);
    const elsewhere = join(fx.root, "elsewhere");
    mkdirSync(join(elsewhere, "inside"), { recursive: true });
    mkdirSync(fx.cache, { recursive: true });
    if (kind === "folder") mkdirSync(join(fx.cache, "op", "inside"), { recursive: true });
    else symlinkSync(elsewhere, join(fx.cache, "op"));
    const calls = await Promise.all(Array.from({ length: 8 }, () => fx.start({ OP_TEST_BARRIER: "8" })));
    for (const call of calls) assert.deepEqual([call.status, call.stdout], [0, "fake op amd64: --version\n"], `${kind}: ${call.stderr}`);
    verifiedCache(fx);
    assert.ok(existsSync(join(elsewhere, "inside")), `${kind}: nothing outside the cache was touched`);
  }
});

test("op never removes what another call just put at op's path: a call that repaired a folder there before another installed still finds a whole op to run", { skip: NEEDS.gpgv }, async (t) => {
  // A deterministic interleaving, by an rm on PATH: B's rm of op's path, if it has one, waits until op is a regular file
  // (A's install), removes it, says so, and holds B there until A has ended; A's last rm before it runs op (of its
  // download folder) waits up to 1.5 s for B's word. A shim that removes op's path to repair it loses A's op in that gap,
  // and A exits 127; one that renames over it never calls that rm.
  const fx = opFixture(t);
  const op = join(fx.cache, "op");
  const mark = join(fx.root, "b-removed-op");
  const aDone = join(fx.root, "a-done");
  const rm = spawnSync("sh", ["-c", "command -v rm"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(fx.bin, "rm"), `#!/bin/sh\nfor arg; do case "$arg" in "${op}") target=1 ;; "${fx.root}"/agentrun-op.*) part=1 ;; esac; done\nif [ "$OP_TEST_ROLE" = B ] && [ -n "$target" ]; then i=0; while { [ ! -f "${op}" ] || [ -L "${op}" ]; } && [ $i -lt 300 ]; do sleep 0.01; i=$((i + 1)); done; "${rm}" "$@"; status=$?; : >"${mark}"; i=0; while [ ! -e "${aDone}" ] && [ $i -lt 300 ]; do sleep 0.01; i=$((i + 1)); done; exit $status; fi\nif [ "$OP_TEST_ROLE" = A ] && [ -n "$part" ]; then i=0; while [ ! -e "${mark}" ] && [ $i -lt 150 ]; do sleep 0.01; i=$((i + 1)); done; fi\nexec "${rm}" "$@"\n`, { mode: 0o755 });
  mkdirSync(join(op, "inside"), { recursive: true });
  const [b, a] = await Promise.all([fx.start({ OP_TEST_ROLE: "B" }), fx.start({ OP_TEST_ROLE: "A", OP_TEST_DELAY: "0.5" }).then((call) => (writeFileSync(aDone, ""), call))]);
  assert.deepEqual([a.status, a.stdout], [0, "fake op amd64: --version\n"], `A: ${a.stderr}`);
  assert.deepEqual([b.status, b.stdout], [0, "fake op amd64: --version\n"], `B: ${b.stderr}`);
  verifiedCache(fx);
});

test("op installs over a folder at its stamp's path: the stamp ends a regular file and the next call downloads nothing", { skip: NEEDS.gpgv }, (t) => {
  const fx = opFixture(t);
  mkdirSync(join(fx.cache, "op.verified", "inside"), { recursive: true });
  let ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  verifiedCache(fx);
  ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, "fake op amd64: --version\n", ""]);
  assert.deepEqual(fx.requests(), [url("amd64")], "one download");
});

test("op refuses a good signature by a key other than the pinned fingerprint's, and one by an expired or revoked key, though gpgv exits 0 for each", { skip: NEEDS.gpgv }, (t) => {
  const refused = (fx, why) => {
    const ran = fx.run();
    assert.equal(ran.status, 1, ran.stderr);
    assert.match(ran.stderr, new RegExp(`op\\.sig is not a good signature by 1Password's code-signing key \\([0-9A-F]{40}\\) \\(${why}\\), so the download was removed and nothing runs`));
    assert.ok(!existsSync(fx.cache) && fx.left() === "" && !ran.stdout.includes("fake op"), "nothing ran or was cached");
  };
  // The test key, its good signature, and a fingerprint pin that is not the test key's: the pin alone refuses it.
  refused(opFixture(t, { fingerprint: "0".repeat(40) }), "no single good signature by the pinned key");
  refused(opFixture(t, { key: OP_EXPIRED }), "gpgv says KEYEXPIRED");
  refused(opFixture(t, { key: OP_REVOKED }), "gpgv says REVKEYSIG");
});

test("op downloads the zip of the machine's architecture, and none for another", { skip: NEEDS.gpgv }, (t) => {
  for (const [machine, arch] of [["x86_64", "amd64"], ["aarch64", "arm64"], ["arm64", "arm64"]]) {
    const fx = opFixture(t);
    const ran = fx.run({ machine });
    assert.deepEqual([ran.status, ran.stdout], [0, `fake op ${arch}: --version\n`], ran.stderr);
    assert.deepEqual(fx.requests(), [url(arch)], machine);
  }
  const fx = opFixture(t);
  const ran = fx.run({ machine: "riscv64" });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /no 1Password CLI download for riscv64/);
  assert.deepEqual(fx.requests(), []);
});

test("op with no egress exits 1 after one try, saying the 1Password CLI needs egress to cache.agilebits.com", (t) => {
  const egress = /the download failed: the 1Password CLI needs egress to cache\.agilebits\.com, once, to cache it/;
  const fx = opFixture(t);
  rmSync(fx.served, { recursive: true });
  let ran = fx.run();
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, egress);
  assert.deepEqual(fx.requests(), [url("amd64")], "one request, no retry");
  assert.ok(!existsSync(fx.cache) && fx.left() === "");
  // The real curl, through a proxy nothing listens on: refused at once, as a closed-egress box's is.
  rmSync(join(fx.bin, "curl"));
  ran = fx.run({ env: { https_proxy: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9" } });
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, egress);
  assert.ok(!existsSync(fx.cache) && fx.left() === "");
});

test("op without gpgv says the signature is not checked, runs on the pinned sums alone, and stamps only them; a later call with gpgv checks op.sig before it trusts that", { skip: NEEDS.gpgv }, (t) => {
  const fx = opFixture(t);
  let ran = fx.run({ path: noGpgv(fx) });
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  assert.match(ran.stderr, /gpgv is not installed, so 1Password's signature is not checked: the pinned sha256 sums are/);
  assert.equal(readFileSync(join(fx.cache, "op.verified"), "utf8"), stampOf("sha256"), "the stamp says only the sums were checked");
  assert.equal(fx.run({ path: noGpgv(fx) }).stdout, "fake op amd64: --version\n", "without gpgv, that stamp is trusted as before");
  // With gpgv: op is checked against the op.sig kept beside it, and the stamp becomes gpg, with no download.
  ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, "fake op amd64: --version\n", ""]);
  verifiedCache(fx);
  assert.deepEqual(fx.requests(), [url("amd64")], "one download");
});

test("op refuses a cached op stamped by its sums alone whose signature gpgv now finds by an expired or revoked key, and sets it aside", { skip: NEEDS.gpgv }, (t) => {
  for (const [key, why] of [[OP_EXPIRED, "KEYEXPIRED"], [OP_REVOKED, "REVKEYSIG"]]) {
    const fx = opFixture(t, { key });
    assert.equal(fx.run({ path: noGpgv(fx) }).status, 0, "installed without gpgv");
    assert.equal(readFileSync(join(fx.cache, "op.verified"), "utf8"), stampOf("sha256"));
    const ran = fx.run();
    assert.equal(ran.status, 1, ran.stderr);
    assert.match(ran.stderr, new RegExp(`op\\.sig is not a good signature by 1Password's code-signing key \\(${key.fingerprint}\\) \\(gpgv says ${why}\\), so it set aside op\\.verified, op, op\\.sig and nothing runs`));
    assert.doesNotMatch(ran.stdout, /fake op/, `${why}: op did not run`);
    assert.deepEqual(cacheEntries(fx), [], `${why}: op, op.sig and the stamp are set aside, and nothing is left`);
    assert.deepEqual(fx.requests(), [url("amd64")], `${why}: no download yet`);
  }
});

test("op with gpgv that cannot make a check (no base64 to decode the key) keeps a sha256-stamped cache and runs it, and a later healthy call upgrades it", { skip: NEEDS.gpgv }, (t) => {
  const fx = opFixture(t);
  assert.equal(fx.run({ path: noGpgv(fx) }).status, 0, "installed without gpgv");
  let ran = fx.run({ path: noGpgv(fx, { name: "no-base64", with: ["gpgv"], without: ["base64"] }) });
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  assert.match(ran.stderr, /op\.sig could not be checked \(base64 is missing\), so the pinned sha256 sums are all that was checked, as without gpgv/);
  assert.equal(readFileSync(join(fx.cache, "op.verified"), "utf8"), stampOf("sha256"), "the stamp stays sha256");
  assert.deepEqual(cacheEntries(fx), ["op", "op.sig", "op.verified"], "nothing is set aside");
  ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, "fake op amd64: --version\n", ""]);
  verifiedCache(fx);
  assert.deepEqual(fx.requests(), [url("amd64")], "one download");
});

test("op's first use without gpgv needs no base64: it installs on the pinned sums, runs op, and stamps sha256", { skip: NEEDS.gpgv }, (t) => {
  const fx = opFixture(t);
  const ran = fx.run({ path: noGpgv(fx, { name: "no-base64-no-gpgv", without: ["base64"] }) });
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  assert.match(ran.stderr, /gpgv is not installed, so 1Password's signature is not checked/);
  assert.equal(readFileSync(join(fx.cache, "op.verified"), "utf8"), stampOf("sha256"));
  assert.deepEqual(cacheEntries(fx), ["op", "op.sig", "op.verified"]);
  assert.deepEqual(fx.requests(), [url("amd64")]);
});

test("op that refuses a cached op.sig sets aside only what it checked: a set another call installed meanwhile stays, and that call runs", { skip: NEEDS.gpgv }, async (t) => {
  // A sha256-stamped cache whose op.sig is a good signature of other bytes (gpgv says BADSIG). A's mv pauses right after
  // it sets the stamp aside, until B, seeing no stamp, has downloaded and installed a fresh verified set.
  const fx = opFixture(t);
  assert.equal(fx.run({ path: noGpgv(fx) }).status, 0);
  writeFileSync(join(fx.cache, "op.sig"), Buffer.from(OP_FAKE.arm64.sig, "base64"));
  const [paused, resume] = [join(fx.root, "a-paused"), join(fx.root, "a-resume")];
  const mv = spawnSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(fx.bin, "mv"), `#!/bin/sh\nfor arg; do case "$arg" in -*) ;; *) src=$arg; break ;; esac; done\n"${mv}" "$@"\nstatus=$?\nif [ "$OP_TEST_ROLE" = A ] && [ "$src" = "${join(fx.cache, "op.verified")}" ]; then : >"${paused}"; i=0; while [ ! -e "${resume}" ] && [ $i -lt 1000 ]; do sleep 0.01; i=$((i + 1)); done; fi\nexit $status\n`, { mode: 0o755 });
  const a = fx.start({ OP_TEST_ROLE: "A" });
  for (let i = 0; i < 500 && !existsSync(paused); i++) await new Promise((done) => setTimeout(done, 10));
  assert.ok(existsSync(paused), "A set the stamp aside and paused");
  const b = fx.run();
  writeFileSync(resume, "");
  const refused = await a;
  assert.deepEqual([b.status, b.stdout], [0, "fake op amd64: --version\n"], `B: ${b.stderr}`);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /\(gpgv says BADSIG\), so it set aside op\.verified and nothing runs/);
  verifiedCache(fx);
});

/** A sha256-stamped cache (installed without gpgv), with its op.sig swapped for SIG when given. */
function sha256Cache(t, sig) {
  const fx = opFixture(t);
  assert.equal(fx.run({ path: noGpgv(fx) }).status, 0, "installed without gpgv");
  if (sig !== undefined) writeFileSync(join(fx.cache, "op.sig"), Buffer.from(sig, "base64"));
  return fx;
}

test("op without stat still refuses a bad cached signature and sets the cache aside as it is, so the next call downloads fresh", { skip: NEEDS.gpgv }, (t) => {
  const fx = sha256Cache(t, OP_FAKE.arm64.sig);
  let ran = fx.run({ path: noGpgv(fx, { name: "no-stat", with: ["gpgv"], without: ["stat"] }) });
  assert.equal(ran.status, 1, ran.stderr);
  assert.doesNotMatch(ran.stdout, /fake op/, "op did not run");
  assert.match(ran.stderr, /\(gpgv says BADSIG\), so it set aside op\.verified, op, op\.sig and nothing runs/);
  assert.deepEqual(cacheEntries(fx), [], "the entries are set aside");
  ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  assert.deepEqual(fx.requests(), [url("amd64"), url("amd64")], "and the next call downloads fresh");
  verifiedCache(fx);
});

/** Whether this user can still write in DIR after chmod 0555, as root can, or a filesystem that ignores modes. */
const writesThrough = (dir) => {
  const probe = join(dir, ".write-probe");
  try {
    writeFileSync(probe, "");
  } catch {
    return false;
  }
  rmSync(probe, { force: true });
  return true;
};

test("op with no scratch folder (TMPDIR missing or read-only) runs a sha256-stamped cache unchecked, and on first use says TMPDIR cannot be written", { skip: NEEDS.gpgv }, (t) => {
  const fx = sha256Cache(t);
  const readOnly = join(fx.root, "read-only-tmp");
  mkdirSync(readOnly);
  chmodSync(readOnly, 0o555);
  if (writesThrough(readOnly)) {
    chmodSync(readOnly, 0o755);
    t.skip("this user can write through 0555");
    return;
  }
  try {
    for (const tmp of [join(fx.root, "missing"), readOnly]) {
      const ran = fx.run({ env: { TMPDIR: tmp } });
      assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
      assert.match(ran.stderr, new RegExp(`op\\.sig could not be checked \\(no scratch folder could be made in ${tmp} \\(TMPDIR\\)\\)`));
      assert.equal(readFileSync(join(fx.cache, "op.verified"), "utf8"), stampOf("sha256"), "the stamp is unchanged");
    }
  } finally {
    chmodSync(readOnly, 0o755);
  }
  const first = opFixture(t);
  const ran = first.run({ env: { TMPDIR: join(first.root, "missing") } });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, new RegExp(`no download folder could be made in ${join(first.root, "missing")}: set TMPDIR to a folder this user can write`));
  assert.deepEqual(first.requests(), []);
});

test("op runs a verified sha256-stamped cache whose folder is read-only, saying the stamp could not be upgraded", { skip: NEEDS.gpgv }, (t) => {
  const fx = sha256Cache(t);
  chmodSync(fx.cache, 0o555);
  if (writesThrough(fx.cache)) {
    chmodSync(fx.cache, 0o755);
    t.skip("this user can write through 0555");
    return;
  }
  let ran;
  try {
    ran = fx.run();
  } finally {
    chmodSync(fx.cache, 0o755);
  }
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  assert.match(ran.stderr, /op\.sig is good, but the stamp in \S+ could not be upgraded to gpg, so a later call checks op\.sig again/);
  assert.equal(readFileSync(join(fx.cache, "op.verified"), "utf8"), stampOf("sha256"), "the stamp is still sha256");
  assert.deepEqual(fx.requests(), [url("amd64")]);
});

/** A gpgv on the fixture's PATH that prints STATUS on its status fd and exits CODE, whatever it is given. */
const fakeGpgv = (fx, status, code = 0) => writeFileSync(join(fx.bin, "gpgv"), `#!/bin/sh\nprintf '%s' '${status}'\nexit ${code}\n`, { mode: 0o755 });
const refusedNothingRan = (fx, ran, why, tail) => {
  assert.equal(ran.status, 1, ran.stderr);
  assert.doesNotMatch(ran.stdout, /fake op/, `${why}: op did not run`);
  assert.ok(ran.stderr.includes(`op.sig is not a good signature by 1Password's code-signing key (${OP_TEST_FINGERPRINT}) (${why}), so ${tail}`), `${why}: ${ran.stderr}`);
};

test("op refuses an op.sig gpgv finds no signature in (junk or empty), with the real gpgv: no check is never a pass", { skip: NEEDS.gpgv }, (t) => {
  for (const [name, sig] of [["junk", Buffer.from("not a signature").toString("base64")], ["empty", ""]]) {
    const fx = opFixture(t, { key: { key: OP_TEST_KEY, fingerprint: OP_TEST_FINGERPRINT, sig } });
    refusedNothingRan(fx, fx.run(), "gpgv says NODATA", "the download was removed and nothing runs");
    assert.ok(!existsSync(fx.cache), `${name}: nothing is cached`);
    const cached = sha256Cache(t, sig);
    refusedNothingRan(cached, cached.run(), "gpgv says NODATA", "it set aside op.verified, op, op.sig and nothing runs");
    assert.deepEqual(cacheEntries(cached), [], `${name}: the cache is set aside`);
  }
});

test("op allows only one GOODSIG and VALIDSIG of the pinned key: VALIDSIG alone, an unknown status line, or a failed gpgv with nothing it knows is refused", { skip: NEEDS.gpgv }, (t) => {
  const validsig = `[GNUPG:] VALIDSIG ${OP_TEST_FINGERPRINT} 2026-12-17 1 0 4 0 22 10 00 ${OP_TEST_FINGERPRINT}\n`;
  const good = `[GNUPG:] NEWSIG\n[GNUPG:] GOODSIG DC7BF2748603E585 op shim test key\n${validsig}`;
  for (const [status, code, why] of [
    [`[GNUPG:] NEWSIG\n${validsig}`, 0, "no single good signature by the pinned key"],
    [`${good}[GNUPG:] SOMETHING_NEW 1\n`, 0, "gpgv says SOMETHING_NEW"],
    ["", 2, "gpgv exited 2"],
    [`${good}${good}`, 0, "no single good signature by the pinned key"],
  ]) {
    const fx = opFixture(t);
    fakeGpgv(fx, status, code);
    refusedNothingRan(fx, fx.run(), why, "the download was removed and nothing runs");
    assert.ok(!existsSync(fx.cache), `${why}: nothing is cached`);
  }
  // And the same fake gpgv saying the good status runs op: the refusals above are the status, not the fake.
  const passes = opFixture(t);
  fakeGpgv(passes, good);
  assert.deepEqual([passes.run().stdout, readFileSync(join(passes.cache, "op.verified"), "utf8")], ["fake op amd64: --version\n", stampOf("gpg")]);
});

test("op refuses a sha256-stamped cache whose check now sees VALIDSIG alone, and sets it aside", { skip: NEEDS.gpgv }, (t) => {
  const cached = sha256Cache(t);
  fakeGpgv(cached, `[GNUPG:] NEWSIG\n[GNUPG:] VALIDSIG ${OP_TEST_FINGERPRINT} 2026-12-17 1 0 4 0 22 10 00 ${OP_TEST_FINGERPRINT}\n`);
  refusedNothingRan(cached, cached.run(), "no single good signature by the pinned key", "it set aside op.verified, op, op.sig and nothing runs");
  assert.deepEqual(cacheEntries(cached), []);
});

test("op refuses a GOODSIG of another key beside a VALIDSIG of the pinned one, and takes the pinned key's id in either case", { skip: NEEDS.gpgv }, (t) => {
  const validsig = `[GNUPG:] VALIDSIG ${OP_TEST_FINGERPRINT} 2026-12-17 1 0 4 0 22 10 00 ${OP_TEST_FINGERPRINT}\n`;
  const other = `[GNUPG:] NEWSIG\n[GNUPG:] GOODSIG 0123456789ABCDEF another key\n${validsig}`;
  const why = "the good signature's key id is not the pinned key's";
  const fx = opFixture(t);
  fakeGpgv(fx, other);
  refusedNothingRan(fx, fx.run(), why, "the download was removed and nothing runs");
  assert.ok(!existsSync(fx.cache), "nothing is cached");
  const cached = sha256Cache(t);
  fakeGpgv(cached, other);
  refusedNothingRan(cached, cached.run(), why, "it set aside op.verified, op, op.sig and nothing runs");
  assert.deepEqual(cacheEntries(cached), []);
  const lower = opFixture(t);
  fakeGpgv(lower, `[GNUPG:] NEWSIG\n[GNUPG:] GOODSIG ${OP_TEST_FINGERPRINT.slice(-16).toLowerCase()} op shim test key\n${validsig}`);
  assert.deepEqual([lower.run().stdout, readFileSync(join(lower.cache, "op.verified"), "utf8")], ["fake op amd64: --version\n", stampOf("gpg")]);
});

test("op whose embedded key is broken says so loudly, runs nothing, and leaves a cache as it is", { skip: NEEDS.gpgv }, (t) => {
  const broken = (fx) => writeFileSync(join(fx.root, "op"), readFileSync(join(fx.root, "op"), "utf8").replace(/<<'KEY'\n[^]*?\nKEY\n/, "<<'KEY'\nKEY\n"), { mode: 0o755 });
  const fx = opFixture(t);
  broken(fx);
  let ran = fx.run();
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /the embedded 1Password key in this shim is broken \(its sha256 is not the pinned [0-9a-f]{64}\), so nothing runs/);
  assert.doesNotMatch(ran.stdout, /fake op/);
  assert.ok(!existsSync(fx.cache), "nothing is installed");
  const cached = sha256Cache(t);
  broken(cached);
  ran = cached.run();
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /the embedded 1Password key in this shim is broken/);
  assert.doesNotMatch(ran.stdout, /fake op/);
  assert.deepEqual(cacheEntries(cached), ["op", "op.sig", "op.verified"], "the cache is not set aside: it is not the cache's fault");
  assert.equal(readFileSync(join(cached.cache, "op.verified"), "utf8"), stampOf("sha256"));
});

test("op trusts a gpg stamp without checking op.sig again", { skip: NEEDS.gpgv }, (t) => {
  const fx = opFixture(t);
  assert.equal(fx.run().status, 0);
  writeFileSync(join(fx.cache, "op.sig"), "not a signature");
  const ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, "fake op amd64: --version\n", ""]);
  assert.equal(readFileSync(join(fx.cache, "op.verified"), "utf8"), stampOf("gpg"));
  assert.deepEqual(fx.requests(), [url("amd64")]);
});

test("op puts the stamp only after op: a call that fails putting op leaves no stamp to vouch for what was there", { skip: NEEDS.gpgv }, (t) => {
  // A file of the fake op's size, but not it, at op's path with no stamp, and an mv on PATH that fails to put op there.
  const fx = opFixture(t);
  const op = join(fx.cache, "op");
  const fake = OP_FAKE.amd64.op;
  const other = '#!/bin/sh\necho "other op ran"\n';
  mkdirSync(fx.cache, { recursive: true });
  writeFileSync(op, `${other}${"#".repeat(fake.length - other.length - 1)}\n`, { mode: 0o755 });
  assert.equal(readFileSync(op).length, fake.length);
  const mv = spawnSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(fx.bin, "mv"), `#!/bin/sh\nfor arg; do last=$arg; done\n[ "$last" != "${op}" ] || exit 1\nexec "${mv}" "$@"\n`, { mode: 0o755 });
  let ran = fx.run();
  assert.notEqual(ran.status, 0, "putting op failed");
  assert.ok(!existsSync(join(fx.cache, "op.verified")), "and no stamp was put");
  rmSync(join(fx.bin, "mv"));
  ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  verifiedCache(fx);
});

test("op sweeps what killed calls left an hour ago or more, staged or set aside in the cache and download folders, and keeps a running or paused call's, and anything else", { skip: NEEDS.gpgv }, (t) => {
  const fx = opFixture(t);
  assert.equal(fx.run().status, 0);
  const hourAgo = new Date(Date.now() - 61 * 60 * 1000);
  const dead = spawnSync("true").pid;
  const live = process.pid;
  const at = (folder, name) => join(folder === "cache" ? fx.cache : fx.root, name);
  // Swept: a killed call's entries, an hour old.
  const old = [at("cache", `.op.${dead}.aaaaaa`), at("cache", `.op.sig.${dead}.aaaaaa`), at("cache", `.op.verified.${dead}.aaaaaa`), at("cache", `.aside.${dead}.aaaaaa`), at("tmp", `agentrun-op.${dead}.aaaaaa`)];
  // Kept: a killed call's fresh entries, a live (or paused) call's old ones, and old entries that only share a prefix.
  const fresh = [at("cache", `.op.${dead}.bbbbbb`), at("tmp", `agentrun-op.${dead}.bbbbbb`)];
  const kept = [at("cache", `.op.${live}.cccccc`), at("tmp", `agentrun-op.${live}.cccccc`), at("tmp", "agentrun-op.log"), at("tmp", `agentrun-op.${dead}.notes.txt`), at("tmp", `agentrun-op.${dead}.dddddd`)];
  for (const path of [...old, ...fresh, ...kept]) {
    if (/aside|agentrun-op\.\d+\.[a-c]{6}$/.test(path)) mkdirSync(join(path, "inside"), { recursive: true });
    else writeFileSync(path, "staged");
  }
  for (const path of [...old, ...kept]) utimesSync(path, hourAgo, hourAgo);
  const ran = fx.run();
  assert.deepEqual([ran.status, ran.stdout], [0, "fake op amd64: --version\n"], ran.stderr);
  for (const path of old) assert.ok(!existsSync(path), `${path} is swept`);
  for (const path of [...fresh, ...kept]) assert.ok(existsSync(path), `${path} is kept`);
  for (const name of ["op", "op.sig", "op.verified"]) assert.ok(lstatSync(join(fx.cache, name)).isFile(), `${name} is untouched`);
  // A sweep that cannot remove what it would (a temp folder no longer writable) never stops a call.
  const readOnly = join(fx.root, "read-only");
  mkdirSync(join(readOnly, `agentrun-op.${dead}.eeeeee`, "inside"), { recursive: true });
  utimesSync(join(readOnly, `agentrun-op.${dead}.eeeeee`), hourAgo, hourAgo);
  chmodSync(readOnly, 0o555);
  let blocked;
  try {
    blocked = fx.run({ env: { TMPDIR: readOnly } });
  } finally {
    chmodSync(readOnly, 0o755);
  }
  assert.deepEqual([blocked.status, blocked.stdout], [0, "fake op amd64: --version\n"], blocked.stderr);
});

test("op downloads nothing while its pins read TODO-pin: no unpinned fallback, not one request", (t) => {
  const fx = opFixture(t);
  writeFileSync(join(fx.root, "op"), OP.replace(/^(OP_(?:ZIP_)?SHA256_(?:AMD64|ARM64))=\S+$/gm, "$1=TODO-pin"), { mode: 0o755 });
  const ran = fx.run();
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /not pinned in this image yet, so nothing is downloaded/);
  assert.deepEqual(fx.requests(), [], "curl never ran");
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

test("gh is the vendor's release at 2.82.1 or newer, each arch's download checked by its pinned sum before it is unpacked, beside Debian's /usr/bin/gh", () => {
  assert.equal(pin("GH_VERSION"), "2.108.0");
  assert.ok(atLeast(parts(pin("GH_VERSION")), parts("2.82.1")), "no gh pr edit asks for classic projects");
  // GitHub CLI's gh_2.108.0_checksums.txt.
  assert.equal(pin("GH_SHA256_AMD64"), "09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e");
  assert.equal(pin("GH_SHA256_ARM64"), "46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02");
  assert.match(INSTALL, /^amd64\) .*\bgh_sum=\$GH_SHA256_AMD64 ;;$/m);
  assert.match(INSTALL, /^arm64\) .*\bgh_sum=\$GH_SHA256_ARM64 ;;$/m);
  const step = INSTALL.match(/^gh_release\(\) \{\n([^]*?)^\}$/m)?.[1] ?? "";
  assert.match(step, /^\tif \[ "\$\(tool_gh_version \/usr\/local\/bin\/gh 2>\/dev\/null\)" != "\$GH_VERSION" \]; then$/m, "the step looks for what it makes first");
  const at = (text) => {
    assert.ok(step.includes(text), text);
    return step.indexOf(text);
  };
  assert.ok(at('fetch "https://github.com/cli/cli/') < at("tar -xzf /tmp/gh.tar.gz"), "the sum is checked before anything is unpacked");
  at('/tmp/gh.tar.gz "$gh_sum" sha256sum');
  at("install -m 0755 -o root -g root /tmp/gh/bin/gh /usr/local/bin/gh");
  assert.doesNotMatch(INSTALL.replace(/^\s*#.*$/gm, ""), /\/usr\/bin\/gh\b/, "Debian's gh is left alone");
});

test("the build's gh check passes the pinned version, with usage data off, as a run's command gets it: the tool user, a clean environment and image.env's lines", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "box-dev-gh-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const path = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const imageEnv = join(bin, "etc/image.env");
  const log = join(bin, "asked");
  // The script with an image.env of the test's own. setpriv records what it is asked to start, and starts it with the
  // test's folder first on PATH, where gh is a fake; every other word, env -i among them, is the script's.
  assert.equal(pin("IMAGE_ENV"), "/etc/agentrun/image.env");
  assert.ok(readFileSync(new URL("../src/image-spec.ts", import.meta.url), "utf8").includes(`IMAGE_ENV_FILE = "${pin("IMAGE_ENV")}"`));
  assert.ok(readFileSync(new URL("../daemon/internal/execrun/credential.go", import.meta.url), "utf8").includes(`imageEnvPath = "${pin("IMAGE_ENV")}"`), "the file computerd reads");
  const script = join(bin, "install-dev.sh");
  writeFileSync(script, read("install-dev.sh").replace(`IMAGE_ENV=${pin("IMAGE_ENV")}\n`, `IMAGE_ENV=${imageEnv}\n`));
  writeFileSync(join(bin, "dpkg"), "#!/bin/sh\necho amd64\n", { mode: 0o755 });
  writeFileSync(join(bin, "chown"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "setpriv"), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\nshift 3\nn=$#\nfor a; do case $a in PATH=*) a="PATH=${bin}:\${a#PATH=}" ;; esac; set -- "$@" "$a"; done\nshift "$n"\nexec "$@"\n`, { mode: 0o755 });
  const gh = (version) => writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf 'gh version ${version} (2026-12-16)\\n'\n`, { mode: 0o755 });
  // GH_TELEMETRY=false in the check's own environment: a run's command does not get it from there.
  const run = (command) => spawnSync("sh", [script, command], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: bin, GH_TELEMETRY: "false" } });

  gh(pin("GH_VERSION"));
  const without = run("tool_gh");
  assert.equal(without.status, 1, "no image.env");
  assert.match(without.stderr, /the tool user's commands do not get GH_TELEMETRY=false/);

  for (let i = 0; i < 2; i++) assert.equal(run("image_env").status, 0);
  assert.equal(readFileSync(imageEnv, "utf8"), "GH_TELEMETRY=false\n", "one line, however often the build runs");
  rmSync(log);
  const ok = run("tool_gh");
  assert.equal(ok.status, 0, ok.stderr);
  const asked = readFileSync(log, "utf8").split("\n");
  const home = asked.find((word) => word.startsWith("HOME="));
  assert.deepEqual(asked.slice(0, 10), ["--reuid=2510", "--regid=2510", "--clear-groups", "env", "-i", `PATH=${path}`, "GH_TELEMETRY=false", home, "gh", "--version"]);
  assert.ok(home.startsWith(`HOME=${bin}/`) && !existsSync(home.slice("HOME=".length)), "a home of its own, removed");

  for (const version of ["2.46.0", `${pin("GH_VERSION")}0`, `${pin("GH_VERSION")}-1`, ""]) {
    gh(version);
    const refused = run("tool_gh");
    assert.equal(refused.status, 1, version);
    assert.match(refused.stderr, /the tool user's gh is not /, version);
  }
  gh(pin("GH_VERSION"));
  writeFileSync(imageEnv, "GH_TELEMETRY=true\n");
  assert.equal(run("tool_gh").status, 1, "usage data on");
  assert.match(INSTALL.match(/^checked\(\) \{\n([^]*?)^\}$/m)?.[1] ?? "", /^\ttool_gh$/m, "the build's checks run it");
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
  assert.equal(version("GitHub CLI (gh)"), pin("GH_VERSION"));
  for (const name of ["PostgreSQL", "pgvector", "Valkey"]) assert.ok(version(name), name);
  const op = /^OP_VERSION=(\S+)$/m.exec(OP)?.[1];
  assert.ok(version("1Password CLI (op)").startsWith(`${op} `), "the op shim's pinned version, never in the image");
  for (const tool of tools) assert.ok(tool.license && tool.source, tool.name);
});
