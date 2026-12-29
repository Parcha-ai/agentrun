// An image bakes agy (an owner-installed harness, harness-owned.ts) as it bakes Claude Code and Codex: its pinned archive
// downloaded and checked by the same installer `agentrun harness install` runs, laid at <root>/<id>@<version>-<platform>,
// its binary made exec-only and sealed beside it with the archive's pinned sha256 (sealArchiveBake). A server whose image
// holds that install uses it, never its data's: looked at without reading the binary's bytes beyond the pin's check, and
// refused, naming no path, when the install is not the build's (not held alone, no seal, another archive's seal, a file
// added or changed).
//
// These rows bake a probe harness from an archive made here (an ELF-headed file, its digests pinned for every platform),
// with the image's root named by AGENTRUN_BAKED_HARNESSES. The rows that lay root's files and look as uid 1000 (the
// server's user, who can't read the exec-only binary) write /etc/agentrun/baked-harnesses: they run only as root where
// AGENTRUN_TEST_WRITES_ETC=1 says the machine is a throwaway container. AGENTRUN_TEST_AGY_ARCHIVE names the real agy
// 1.5.14 archive for linux-x86_64, which the last row bakes and runs, exec-only, as uid 1000. HARNESS_OWNED_MODULE names
// another build of harness-owned.js (a mutant) to run against.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { scratch } from "./support.mjs";

const MODULE = process.env.HARNESS_OWNED_MODULE ?? fileURLToPath(new URL("../dist/harness-owned.js", import.meta.url));
const { ownerInstalled } = await import(MODULE);
const { DATA_ENV } = await import("../dist/files.js");
const { acpPackage } = await import("../dist/acp-package.js");
const ROOT_FILE = "/etc/agentrun/baked-harnesses";
const asRoot = process.getuid?.() === 0 && process.env.AGENTRUN_TEST_WRITES_ETC === "1" ? false : "lays root's files and writes /etc/agentrun: run as root in a throwaway container with AGENTRUN_TEST_WRITES_ETC=1";
const REAL = process.env.AGENTRUN_TEST_AGY_ARCHIVE;
const RUNNER = 1000;
const PLATFORMS = ["linux-x86_64", "linux-aarch64", "darwin-x86_64", "darwin-aarch64"];
const PLATFORM = acpPackage().acpPlatform();
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const BINARY = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("probe binary, not a program\n".repeat(64))]);
const NOT_INSTALLED = "PROBE_NOT_INSTALLED";

/** A tar.gz holding `files` (name → bytes, mode), made by tar in a folder of its own. */
function archiveOf(dir, files) {
  const tree = join(dir, "tree");
  mkdirSync(tree, { recursive: true });
  for (const [name, { bytes, mode }] of Object.entries(files)) writeFileSync(join(tree, name), bytes, { mode });
  const out = join(dir, "probe.tar.gz");
  execFileSync("tar", ["-czf", out, "-C", tree, ...Object.keys(files)]);
  return readFileSync(out);
}

/** The probe: an owner-installed harness whose pin is the archive `bytes` (its binary `./probe`, pinned at BINARY's
 *  sha256 unless `binarySha256`), for every platform; `tree`: pinned by its tree instead. */
function probe(bytes, { binarySha256 = sha256(BINARY), tree = false } = {}) {
  const archives = Object.fromEntries(PLATFORMS.map((platform) => [platform, { url: `https://archive.invalid/${platform}/probe.tar.gz`, format: "tar.gz", sha256: sha256(bytes), cmd: "./probe", binarySha256, ...(tree ? { treeSha256: "0".repeat(64) } : {}) }]));
  const pin = { id: "probe", version: "1.0.0", archives };
  return ownerInstalled({ id: "probe", label: "Probe", pin: () => pin, installLine: () => "agentrun harness install probe", notInstalled: () => NOT_INSTALLED, tree });
}

/** A fetch that answers every URL with `bytes`, and counts what it was asked. */
function fetchOf(bytes) {
  const asked = [];
  const fetch = async (url) => (asked.push(String(url)), new Response(bytes, { status: 200 }));
  return { fetch, asked };
}

/** The first folder that `dir`, or a folder above it (as named, and as its real path), fails the rule an install's
 *  look holds them to (harness-install.ts, aboveHeld): held by root or this user, and no group or other write unless
 *  sticky. None: undefined. */
function notHeld(dir) {
  for (const start of [dir, realpathSync(dir)]) {
    for (let at = start; ; at = dirname(at)) {
      const st = statSync(at);
      if (!st.isDirectory() || (st.uid !== 0 && st.uid !== process.getuid()) || ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0)) return `${at} (${(st.mode & 0o7777).toString(8)}, uid ${st.uid})`;
      if (dirname(at) === at) break;
    }
  }
  return undefined;
}

// A temp folder made under umask 0o002 (a regular Ubuntu user's default) is group-writable, and a look refuses an
// install below it, as it should: the fixtures go under the first temp root a look accepts (/tmp, sticky, at worst).
const TEMP_ROOTS = [...new Set([process.env.TMPDIR, tmpdir(), "/tmp"].filter(Boolean))];
const HELD_TEMP = TEMP_ROOTS.find((dir) => existsSync(dir) && notHeld(dir) === undefined);
if (HELD_TEMP === undefined) throw new Error(`no temp root an install's look accepts: ${TEMP_ROOTS.map((dir) => (existsSync(dir) ? notHeld(dir) : `${dir} (missing)`)).join("; ")}`);

/** A scratch folder with an archive of the probe, the image's root `h` and the data's root `data` (empty). */
async function fixture(t, files = { probe: { bytes: BINARY, mode: 0o755 } }) {
  const top = await scratch(t, HELD_TEMP);
  const bytes = archiveOf(join(top, "src"), files);
  const root = join(top, "h");
  const data = join(top, "data");
  mkdirSync(data);
  return { top, bytes, root, data, env: { AGENTRUN_BAKED_HARNESSES: root, [DATA_ENV]: data } };
}

test("bake lays the pinned archive at <root>/<id>@<version>-<platform>, its binary exec-only and sealed with the archive's sha256; nothing else in the root", { skip: existsSync(ROOT_FILE) ? "this machine's image root file would name another root" : false }, async (t) => {
  const { bytes, root, env } = await fixture(t);
  const harness = probe(bytes);
  const { fetch, asked } = fetchOf(bytes);
  const baked = await harness.bake(root, { fetch, platform: PLATFORM });
  const at = join(root, `probe@1.0.0-${PLATFORM}`);
  assert.deepEqual(baked, { version: "1.0.0", platform: PLATFORM, at });
  assert.deepEqual(asked, [`https://archive.invalid/${PLATFORM}/probe.tar.gz`]);
  assert.deepEqual(readdirSync(root).sort(), [`probe@1.0.0-${PLATFORM}`, `probe@1.0.0-${PLATFORM}.seal.json`], "the root holds the install and its seal alone");
  assert.equal(lstatSync(join(at, "probe")).mode & 0o7777, 0o711, "its binary exec-only");
  const seal = JSON.parse(readFileSync(`${at}.seal.json`, "utf8"));
  assert.equal(seal.lock, sha256(bytes), "the seal names the archive it was laid from");
  assert.deepEqual(seal.execOnly, { probe: { sha256: sha256(BINARY), mode: 0o711, size: BINARY.length } });
  assert.equal(lstatSync(`${at}.seal.json`).mode & 0o222, 0, "the seal is read-only");
  assert.deepEqual(await harness.bakedLook(env), { at });
  assert.equal(harness.bakedName(), basename(at), "it names the folder its bake lays, for the image's read-back");
  assert.equal(probe(bytes, { tree: true }).bakedName(), undefined, "a release pinned by its tree bakes none");
});

test("a server whose image holds the install uses it, not its data's, and nothing is downloaded on a run's path", { skip: existsSync(ROOT_FILE) ? "this machine's image root file would name another root" : false }, async (t) => {
  const { bytes, root, data, env } = await fixture(t);
  const harness = probe(bytes);
  await harness.bake(root, { fetch: fetchOf(bytes).fetch, platform: PLATFORM });
  const at = join(root, `probe@1.0.0-${PLATFORM}`);
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (...args) => (fetched.push(String(args[0])), realFetch(...args));
  t.after(() => (globalThis.fetch = realFetch));
  assert.equal(harness.hidden(env), undefined, "listed with no install in its data");
  assert.deepEqual(await harness.missing(env), { binary: join(at, "./probe"), sha256: sha256(BINARY) });
  assert.equal(existsSync(join(data, "harnesses", "probe")), false, "nothing laid in the data");
  assert.deepEqual(fetched, []);
  // Without the image's root, the same server looks in its data, where nothing is installed.
  const plain = { [DATA_ENV]: data };
  assert.equal((await harness.missing(plain)).missing?.code, NOT_INSTALLED);
  assert.equal(await harness.bakedLook(plain), undefined);
});

test("an image's install that is not the build's is refused, naming no path, and the data's install is never used in its place", { skip: existsSync(ROOT_FILE) ? "this machine's image root file would name another root" : false }, async (t) => {
  const refusedFor = async (change) => {
    const { bytes, root, data, env } = await fixture(t);
    const harness = probe(bytes);
    await harness.bake(root, { fetch: fetchOf(bytes).fetch, platform: PLATFORM });
    // The data holds the pinned binary too (installed by hand): it is never used where the image holds an install.
    await harness.install(data, { fetch: fetchOf(bytes).fetch, platform: PLATFORM }, env);
    const at = join(root, `probe@1.0.0-${PLATFORM}`);
    change(at, root);
    const missing = await harness.missing(env);
    assert.ok("missing" in missing, `refused: ${JSON.stringify(missing)}`);
    assert.equal(missing.missing.code.length > 0, true);
    assert.match(missing.missing.message, /can't run here: its image's install of it for /);
    assert.ok(!missing.missing.message.includes(root), `names no path: ${missing.missing.message}`);
    const look = await harness.bakedLook(env);
    assert.ok(look && "why" in look, JSON.stringify(look));
    return missing.missing.message;
  };
  const writable = (path) => chmodSync(path, lstatSync(path).mode | 0o200);
  // A file added beside the binary: the tree is not the seal's.
  assert.match(await refusedFor((at) => (writable(at), writeFileSync(join(at, "sidecar"), "x"))), /its files are not the ones its seal names/);
  // The binary changed (same size): the tree, and the pin's check, both refuse.
  assert.match(await refusedFor((at) => (chmodSync(join(at, "probe"), 0o755), writeFileSync(join(at, "probe"), Buffer.from(BINARY).fill(0x41, 8)))), /its files are not the ones its seal names/);
  // No seal.
  assert.match(await refusedFor((at) => rmSync(`${at}.seal.json`)), /it has no seal from the image's build/);
  // A seal for another archive.
  assert.match(await refusedFor((at) => {
    const path = `${at}.seal.json`;
    const seal = JSON.parse(readFileSync(path, "utf8"));
    chmodSync(path, 0o644);
    writeFileSync(path, JSON.stringify({ ...seal, lock: "f".repeat(64) }));
    chmodSync(path, 0o444);
  }), /it was not laid from the archive this server pins/);
  // A seal another can write.
  assert.match(await refusedFor((at) => chmodSync(`${at}.seal.json`, 0o666)), /it has no seal from the image's build/);
  // The install, or its root, writable by others.
  assert.match(await refusedFor((at) => chmodSync(at, 0o777)), /someone other than root or this server's user can write to it/);
  assert.match(await refusedFor((_at, root) => chmodSync(root, 0o777)), /someone other than root or this server's user can write to it/);
  // hidden says the same, so the harness is not listed.
  const { bytes, root, env } = await fixture(t);
  const harness = probe(bytes);
  await harness.bake(root, { fetch: fetchOf(bytes).fetch, platform: PLATFORM });
  rmSync(`${join(root, `probe@1.0.0-${PLATFORM}`)}.seal.json`);
  assert.match(harness.hidden(env) ?? "", /can't run here: its image's install of it for .*it has no seal/);
});

test("a refused check of the image's binary names no path: one changed in place, and one exec-only under a root the environment alone names", { skip: existsSync(ROOT_FILE) ? "this machine's image root file would name another root" : false }, async (t) => {
  const refusal = async (change) => {
    const { bytes, root, env } = await fixture(t);
    const harness = probe(bytes);
    await harness.bake(root, { fetch: fetchOf(bytes).fetch, platform: PLATFORM });
    change(join(root, `probe@1.0.0-${PLATFORM}`, "probe"));
    const hidden = harness.hidden(env) ?? "";
    const missing = await harness.missing(env);
    const look = await harness.bakedLook(env);
    for (const message of [hidden, missing.missing?.message ?? "", look?.why ?? ""]) {
      assert.match(message, /can't run here: its image's install of it for /);
      assert.ok(!message.includes(root), `names no path: ${message}`);
    }
    return hidden;
  };
  // Its bytes changed, its size and mode kept: listing checks it against the pin.
  assert.match(await refusal((binary) => {
    chmodSync(binary, 0o755);
    writeFileSync(binary, Buffer.from(BINARY).fill(0x41, 8));
    chmodSync(binary, 0o711);
  }), /ACP_BINARY_MISMATCH: .*its binary does not match the pin/);
  // Unreadable to this server's user, with no root file naming the root: it can't be checked by its seal, so it is refused.
  if (process.getuid?.() !== 0) {
    assert.match(await refusal((binary) => chmodSync(binary, 0o111)), /ACP_BINARY_UNREADABLE: .*only an install under the root the image's root file names is checked unread/);
  }
});

test("bake refuses a program the pin does not name, an archive off its pin, and a release pinned by its tree", { skip: existsSync(ROOT_FILE) ? "this machine's image root file would name another root" : false }, async (t) => {
  {
    const { bytes, root } = await fixture(t, { probe: { bytes: BINARY, mode: 0o755 }, helper: { bytes: Buffer.concat([BINARY, Buffer.from("helper")]), mode: 0o755 } });
    await assert.rejects(probe(bytes).bake(root, { fetch: fetchOf(bytes).fetch, platform: PLATFORM }), /holds a program its exec-only set does not name: helper/);
    assert.equal(readdirSync(root).some((name) => name.endsWith(".seal.json")), false, "no seal written");
  }
  {
    const { bytes, root } = await fixture(t);
    await assert.rejects(probe(bytes).bake(root, { fetch: fetchOf(Buffer.concat([bytes, Buffer.from("x")])).fetch, platform: PLATFORM }), /has sha256 .* and the pin is/);
    assert.equal(existsSync(join(root, `probe@1.0.0-${PLATFORM}`)), false);
  }
  {
    const { bytes, root } = await fixture(t);
    await assert.rejects(probe(bytes, { binarySha256: "0".repeat(64) }).bake(root, { fetch: fetchOf(bytes).fetch, platform: PLATFORM }));
    assert.equal(existsSync(`${join(root, `probe@1.0.0-${PLATFORM}`)}.seal.json`), false);
  }
  {
    const { bytes, root } = await fixture(t);
    await assert.rejects(probe(bytes, { tree: true }).bake(root, { fetch: fetchOf(bytes).fetch, platform: PLATFORM }), /pinned by its tree; an image bakes only a release pinned by its binary/);
  }
});

test("the bake script names OpenCode, agy, Muse and Grok among the harnesses it lays", async () => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/bake-harnesses.mjs", import.meta.url)), "/nonexistent-root", "no-such-harness"], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /no harness no-such-harness; one of claude-agent, codex, opencode, agy, muse, grok\n/);
});

// ---- as root, then as the server's user ---------------------------------------------------------------------------------

/** A root under / (every folder above it root's), the image's root file naming it, and uid 1000's data. */
function rootFixture(t) {
  const top = mkdtempSync("/axb-");
  chmodSync(top, 0o755);
  const root = join(top, "h");
  const data = join(top, "data");
  mkdirSync(data, { mode: 0o755 });
  chownSync(data, RUNNER, RUNNER);
  mkdirSync(dirname(ROOT_FILE), { recursive: true, mode: 0o755 });
  writeFileSync(ROOT_FILE, `${root}\n`);
  chmodSync(ROOT_FILE, 0o444);
  t.after(() => {
    rmSync(top, { recursive: true, force: true });
    rmSync(ROOT_FILE, { force: true });
  });
  return { top, root, data };
}

const LOOK = `
const [mod, data, archiveSha, binarySha, platform, cmd, , id] = process.argv.slice(1);
const { ownerInstalled } = await import(mod);
const archives = Object.fromEntries(${JSON.stringify(PLATFORMS)}.map((p) => [p, { url: "https://archive.invalid/" + p, format: "tar.gz", sha256: archiveSha, cmd, binarySha256: binarySha }]));
const pin = { id, version: id === "agy" ? "1.5.14" : "1.0.0", archives };
const harness = ownerInstalled({ id, label: "Probe", pin: () => pin, installLine: () => "x", notInstalled: () => "${NOT_INSTALLED}" });
const env = { AGENTRUN_DATA: data };
let read;
try { (await import("node:fs")).readFileSync(process.argv[7]); read = "read"; } catch (e) { read = e.code; }
console.log(JSON.stringify({ hidden: harness.hidden(env) ?? null, missing: await harness.missing(env), look: (await harness.bakedLook(env)) ?? null, read }));
`;

/** What uid 1000 finds of the probe baked under the image's root: hidden, missing, bakedLook, and whether it can read
 *  `binary`. */
function lookAsServer(data, archiveSha, binarySha, binary, cmd = "./probe", id = "probe") {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", LOOK.replace("AGENTRUN_DATA", DATA_ENV), MODULE, data, archiveSha, binarySha, PLATFORM, cmd, binary, id], { uid: RUNNER, gid: RUNNER, cwd: "/", env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(run.status, 0, `the look as uid ${RUNNER} failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

test("as root, the bake's binary is root's and exec-only; the server's user can't read it, and still finds the install whole by its seal", { skip: asRoot }, async (t) => {
  const { root, data, top } = rootFixture(t);
  const bytes = archiveOf(join(top, "src"), { probe: { bytes: BINARY, mode: 0o755 } });
  const at = (await probe(bytes).bake(root, { fetch: fetchOf(bytes).fetch, platform: PLATFORM })).at;
  const st = lstatSync(join(at, "probe"));
  assert.deepEqual([st.uid, st.mode & 0o7777], [0, 0o711]);
  const seen = lookAsServer(data, sha256(bytes), sha256(BINARY), join(at, "probe"));
  assert.equal(seen.read, "EACCES", "the server's user can't read the binary");
  assert.equal(seen.hidden, null, `listed: ${seen.hidden}`);
  assert.deepEqual(seen.missing, { binary: join(at, "./probe"), sha256: sha256(BINARY) });
  assert.deepEqual(seen.look, { at });
  // Root changes the binary's mode: the seal no longer holds for it unread, and the install is refused.
  chmodSync(join(at, "probe"), 0o751);
  const after = lookAsServer(data, sha256(bytes), sha256(BINARY), join(at, "probe"));
  assert.ok(after.missing.missing, JSON.stringify(after.missing));
  assert.ok(after.hidden);
});

test("as root, the real agy 1.5.14 bakes from its pinned archive and runs exec-only as the server's user", { skip: asRoot || (REAL ? false : "AGENTRUN_TEST_AGY_ARCHIVE is not set: it names the agy 1.5.14 linux-x86_64 archive") }, async (t) => {
  assert.equal(PLATFORM, "linux-x86_64");
  const { root, data } = rootFixture(t);
  const { AGY } = await import("../dist/harness-agy.js");
  const bytes = readFileSync(REAL);
  const { at } = await AGY.bake(root, { fetch: fetchOf(bytes).fetch });
  const binary = join(at, "antigravity");
  assert.deepEqual([lstatSync(binary).uid, lstatSync(binary).mode & 0o7777], [0, 0o711]);
  const pin = acpPackage().AGY_PIN.archives["linux-x86_64"];
  const seen = lookAsServer(data, pin.sha256, pin.binarySha256, binary, pin.cmd, "agy");
  assert.equal(seen.read, "EACCES");
  assert.deepEqual(seen.missing, { binary: join(at, pin.cmd), sha256: pin.binarySha256 });
  const home = mkdtempSync("/tmp/agyhome-");
  chownSync(home, RUNNER, RUNNER);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const version = spawnSync(binary, ["--version"], { uid: RUNNER, gid: RUNNER, cwd: home, env: { PATH: "/usr/bin:/bin", HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, encoding: "utf8", timeout: 60_000 });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), "1.5.14");
});

/** `fn` run with the process's umask `mask` (a regular Ubuntu user's default is 0o002, usergroups), then put back. */
async function underUmask(mask, fn) {
  const before = process.umask(mask);
  try {
    return await fn();
  } finally {
    process.umask(before);
  }
}

test("under a umask that leaves group write on (0o002), a bake's root and install hold no group or other write, and its look finds the install held", { skip: existsSync(ROOT_FILE) ? "this machine's image root file would name another root" : false }, async (t) => {
  const { bytes, root, env } = await fixture(t);
  const harness = probe(bytes);
  const baked = await underUmask(0o002, () => harness.bake(root, { fetch: fetchOf(bytes).fetch, platform: PLATFORM }));
  assert.equal(lstatSync(root).mode & 0o022, 0, `the root: ${(lstatSync(root).mode & 0o777).toString(8)}`);
  assert.equal(lstatSync(baked.at).mode & 0o022, 0, "the install");
  assert.deepEqual(await harness.bakedLook(env), { at: baked.at });
});
