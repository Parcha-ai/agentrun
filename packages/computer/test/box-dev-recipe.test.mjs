// The dev box image (box/dev/Dockerfile, which runs box/dev/install-dev.sh on the box image, published by release.yml's
// box job), read as text: no network and no docker (test/docker/box-dev.docker.test.mjs runs it). It is built FROM
// the box image the box job published, its tag covers the box recipe's hash, every release download is pinned by
// sha256 (pnpm's by sha512) at the versions this repository builds with, and agentrun-dev-services serves 127.0.0.1
// alone, as a user that is not root.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  assert.match(INSTALL, /^""\) packages; go_release; node22_release; bun_release; uv_release; pnpm_release; services; checked ;;$/m, "the whole build, in order");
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
  assert.ok(SERVICES.includes('[ "$(cat "/proc/$pid/comm" 2>/dev/null)" = valkey-server ]'), "the pid file is trusted only while it names a live valkey-server");
  assert.ok(SERVICES.includes('pg_ours_port() { sed -n 4p "$dir/pg/postmaster.pid" 2>/dev/null; }'), "a running cluster's port comes from its postmaster.pid");
  assert.match(SERVICES, /another server answers on 127\.0\.0\.1:\$pg_port/);
  assert.match(SERVICES, /another server answers on 127\.0\.0\.1:\$redis_port/);
  assert.ok(SERVICES.indexOf("another server answers on 127.0.0.1:$redis_port") < SERVICES.indexOf('"$PG_BIN/pg_ctl" -D "$dir/pg" -l'), "both ports are checked before postgres starts");
  assert.match(SERVICES, /bash_background/, "it says to start them from a process whose daemons outlive the call");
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
