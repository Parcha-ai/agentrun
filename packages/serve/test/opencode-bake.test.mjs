// An image holds OpenCode as it holds Claude Code and Codex: laid at its build by `npm ci` from the lock serve ships, its
// program exec-only, sealed. No server ever installs it. An API-only server runs OpenCode only from that install, whole and
// as sealed, and only where AGENTRUN_SERVE_HARNESSES names it; without either it says so, and starts nothing.
//
// npm here is a script of the test's that lays packages made here, or this checkout's own pinned OpenCode. The rows with the
// real OpenCode skip without it; AGENTRUN_OPENCODE_REQUIRE_BINARY=1 (CI) makes them fail. The last row lays root's files,
// writes /etc/agentrun and takes the network away, so it runs as root where AGENTRUN_TEST_WRITES_ETC=1 says the machine is a
// throwaway one: baked-userns.test.mjs, which CI runs so, imports this file.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { bakedTurn, GATEWAY, NEEDS } from "./fixtures/opencode-baked-turn.mjs";

const install = await import("../dist/harness-install.js");
const adapters = await import("../dist/adapters.js");
const { findOpenCode, openCodePackages } = await import("../dist/harness-opencode/binary.js");
const { OpenCodePinMismatch, OPENCODE_BINARY_SHA256 } = await import("../dist/harness-opencode/versions.js");
const { harnessOffers } = await import("../dist/harness.js");
const { harnessOf } = await import("../dist/harness-table.js");

const ENTRY = install.IMAGE_INSTALLS.opencode;
const PINS = await adapters.openCodeInstallPins();
const ROOT_FILE = "/etc/agentrun/baked-harnesses";
const ELF = (tag) => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from(`not a program: ${tag}\n`)]);
/** This machine's platform packages: two on x64 (with AVX2 and without), one on arm64. */
const [FIRST, SECOND] = openCodePackages();
const real = findOpenCode();
const required = process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY === "1";
const noReal = !required && !real?.pkg && "no pinned OpenCode platform package here";
const noStub = !FIRST ? "OpenCode ships no build for this platform" : existsSync(ROOT_FILE) && "this machine's image root file would name another root";

function scratch(t, prefix = "/tmp/opencode-bake-") {
  const dir = mkdtempSync(prefix);
  t.after(() => {
    spawnSync("chmod", ["-R", "u+w", dir]);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** OpenCode's launcher and `programs` (platform package → its binary's bytes, or a file to copy), as npm lays them. */
const packages = (programs) => ({ "opencode-ai": { "bin/opencode.exe": Buffer.from("the launcher's stub\n") }, ...Object.fromEntries(Object.entries(programs).map(([name, bin]) => [name, { "bin/opencode": bin }])) });

/** An image's root in `dir` holding OpenCode, laid by the build's own install and seal, with an npm that lays `laid`. */
async function bake(dir, laid) {
  const files = Object.entries(laid).flatMap(([name, each]) => Object.entries({ ...each, "package.json": Buffer.from(JSON.stringify({ name, version: PINS.version })) }).map(([rel, from]) => [`${name}/${rel}`, typeof from === "string" ? { copy: from } : { base64: from.toString("base64") }]));
  const npm = join(dir, "npm-cli.js");
  writeFileSync(npm, `const fs = require("node:fs"), path = require("node:path");
const at = path.join(process.argv[process.argv.indexOf("--prefix") + 1], "node_modules");
for (const [rel, from] of ${JSON.stringify(files)}) {
  const to = path.join(at, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o755 });
  if (from.copy) fs.copyFileSync(from.copy, to);
  else fs.writeFileSync(to, Buffer.from(from.base64, "base64"));
  fs.chmodSync(to, 0o755);
  if (process.getuid?.() === 0) fs.chownSync(to, 0, 0);
}
`);
  const root = join(dir, "h");
  mkdirSync(root, { mode: 0o755 });
  const at = install.bakedDirOf(root, ENTRY.id, PINS);
  await install.npmInstall(ENTRY, at, PINS, { env: { PATH: process.env.PATH, npm_execpath: npm }, fromImage: false });
  // In an image's build the lock is root's; a copy root makes of a file of this checkout keeps the checkout's owner.
  if (process.getuid?.() === 0) for (const name of ["package.json", "package-lock.json"]) chownSync(join(at, name), 0, 0);
  await install.sealBake(ENTRY, at, PINS);
  return { root, at };
}

const stubbed = (dir) => bake(dir, packages({ [FIRST]: ELF("one") }));
/** opencodeOf on `env`, OpenCode's module a stand-in for it: whether it was loaded, the binary it was asked to check and the
 *  one its adapter was given, or why it was refused. */
async function asked(env, needs = {}, check = async () => undefined) {
  const seen = { loaded: false };
  const load = async () => {
    seen.loaded = true;
    return { OpenCodePinMismatch, OPENCODE_INSTALL: "npm install opencode-ai", verifyOpenCodeAsync: async (found) => ((seen.checked = found), check(found)), openCodeAdapter: (options) => ((seen.run = options.binary), {}) };
  };
  await adapters.opencodeOf({ ...GATEWAY, ...env }, { ...NEEDS, ...needs }, load, false).catch((error) => (seen.refused = error.message));
  return seen;
}

test("the build lays OpenCode from its own lock, its program exec-only and sealed, and keeps a binary its two x64 packages share once", { skip: noStub }, async (t) => {
  const names = [FIRST, SECOND].filter(Boolean);
  const { at } = await bake(scratch(t), packages(Object.fromEntries(names.map((name) => [name, ELF("same")]))));
  const kept = [...names].sort()[0];
  assert.deepEqual(readdirSync(join(at, "node_modules")).sort(), ["opencode-ai", kept].sort());
  const rel = `node_modules/${kept}/bin/opencode`;
  assert.equal(lstatSync(join(at, rel)).mode & 0o7777, 0o711);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(install.bakedSealOf(at), "utf8")).execOnly), [rel]);
  assert.deepEqual(readFileSync(join(at, "package-lock.json")), readFileSync(ENTRY.lock));
  if (!SECOND) return t.diagnostic("OpenCode ships one package for this platform, so there are no two builds to compare");
  // Two builds that differ are both kept, both exec-only.
  const two = await bake(scratch(t), packages({ [FIRST]: ELF("one"), [SECOND]: ELF("two") }));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(install.bakedSealOf(two.at), "utf8")).execOnly).sort(), [FIRST, SECOND].map((name) => `node_modules/${name}/bin/opencode`).sort());
});

test("the build fails on an OpenCode that is not whole at the pin, or that holds a program its set does not name", { skip: noStub }, async (t) => {
  await assert.rejects(bake(scratch(t), packages({})), /lacks its binary for/);
  const laid = packages({ [FIRST]: ELF("one") });
  laid[FIRST]["bin/helper"] = ELF("helper");
  await assert.rejects(bake(scratch(t), laid), /holds a program its exec-only set does not name: .*bin\/helper/);
});

test("no server installs OpenCode: it is an image's alone, and an offer of it never says it installs on first use", { skip: noStub }, async (t) => {
  assert.equal(install.HARNESS_INSTALLS.opencode, undefined);
  assert.deepEqual([harnessOf({}, "opencode").installs, harnessOf({}, "opencode").bakes], [undefined, ENTRY]);
  const offer = (await harnessOffers({ ...GATEWAY, AGENTRUN_API_ONLY: "1", AGENTRUN_SERVE_HARNESSES: "opencode", AGENTRUN_SERVE_DATA: scratch(t) })).find((each) => each.id === "opencode");
  assert.deepEqual([offer.available, offer.installs], [false, undefined]);
  assert.match(offer.reason, /its image holds no install of it for/);
});

test("an API-only server whose operator does not name OpenCode refuses it, baked or not, and loads nothing of it", { skip: noStub }, async (t) => {
  const { root } = await stubbed(scratch(t));
  for (const listed of [undefined, "", " , ", "codex", "opencode-other"]) for (const value of ["1", "typo"]) {
    const seen = await asked({ AGENTRUN_API_ONLY: value, AGENTRUN_BAKED_HARNESSES: root, ...(listed === undefined ? {} : { AGENTRUN_SERVE_HARNESSES: listed }) });
    assert.deepEqual(seen, { loaded: false, refused: adapters.OPENCODE_OFF }, `AGENTRUN_SERVE_HARNESSES=${listed}`);
  }
});

test("an API-only server that names OpenCode and holds none refuses it, though one is beside the server, in words that name no path and no install line", { skip: noStub }, async (t) => {
  const data = scratch(t);
  // The last is a runner whose environment does not say its server is API-only: the store does (cli-run-spec.ts).
  for (const more of [{}, { needs: { noImageInstall: true } }, { env: { AGENTRUN_SERVE_OPENCODE_STANDIN: JSON.stringify({ command: "true" }) } }, { env: { AGENTRUN_API_ONLY: undefined }, needs: { apiOnly: true } }]) {
    const seen = await asked({ AGENTRUN_API_ONLY: "1", AGENTRUN_SERVE_HARNESSES: "opencode", AGENTRUN_SERVE_DATA: data, ...more.env }, more.needs);
    assert.equal(seen.loaded, false, JSON.stringify(more));
    assert.equal(seen.refused, `OpenCode (opencode-ai@${PINS.version}) can't run here: this server is API-only (AGENTRUN_API_ONLY) and fetches no harness at run time, and its image holds no install of it for ${PINS.platform} (an image built with AGENTRUN_BAKE_HARNESSES=opencode holds one).`);
  }
});

test("named and baked, the image's own binary is the one checked and run, on an API-only server and on any other", { skip: noStub }, async (t) => {
  const { root, at } = await stubbed(scratch(t));
  const path = join(at, "node_modules", FIRST, "bin", "opencode");
  for (const env of [{ AGENTRUN_API_ONLY: "1", AGENTRUN_SERVE_HARNESSES: "pi, OpenCode" }, {}]) {
    const seen = await asked({ ...env, AGENTRUN_BAKED_HARNESSES: root });
    assert.deepEqual([seen.refused, seen.checked, seen.run], [undefined, { path, pkg: FIRST, packageVersion: PINS.version }, seen.checked]);
  }
  // A claim's look already found the folder, or that the image holds none: no look of the adapter's own.
  assert.equal((await asked({ AGENTRUN_API_ONLY: "1", AGENTRUN_SERVE_HARNESSES: "opencode" }, { installRoot: at })).run?.path, path);
  assert.deepEqual(await asked({ AGENTRUN_BAKED_HARNESSES: root }, { noImageInstall: true }), { loaded: true, checked: undefined, run: undefined });
  // An image that holds none, on an ordinary server: the one beside it, as before.
  assert.deepEqual(await asked({}), { loaded: true, checked: undefined, run: undefined });
});

test("an install that is not the one its seal names is refused on every server, nothing of it loaded and no other run in its place", { skip: noStub }, async (t) => {
  const changes = {
    "a changed binary": [(at) => {
      const path = join(at, "node_modules", FIRST, "bin", "opencode");
      chmodSync(path, 0o755);
      writeFileSync(path, ELF("two"));
      chmodSync(path, 0o711);
    }, /its files are not the ones its seal names/],
    "no seal": [(at) => rmSync(install.bakedSealOf(at)), /it has no seal from the image's build/],
    "a file others can write": [(at) => chmodSync(join(at, "package.json"), 0o666), /Permissions changed after the image build sealed the install/],
    "a binary gone": [(at) => (chmodSync(join(at, "node_modules", FIRST, "bin"), 0o755), rmSync(join(at, "node_modules", FIRST, "bin", "opencode"))), /it is not whole at the pin/],
  };
  for (const [name, [change, why]] of Object.entries(changes)) {
    const { root, at } = await stubbed(scratch(t));
    change(at);
    for (const env of [{ AGENTRUN_API_ONLY: "1", AGENTRUN_SERVE_HARNESSES: "opencode" }, {}]) {
      const seen = await asked({ ...env, AGENTRUN_BAKED_HARNESSES: root });
      assert.equal(seen.loaded, false, name);
      assert.match(seen.refused, why, name);
      assert.ok(!seen.refused.includes(root) && !/npm (ci|install)/.test(seen.refused), seen.refused);
    }
  }
});

test("a sealed binary that is not the pinned build is refused, naming the pin and no path", { skip: noStub }, async (t) => {
  const { root } = await stubbed(scratch(t));
  const env = { AGENTRUN_API_ONLY: "1", AGENTRUN_SERVE_HARNESSES: "opencode", AGENTRUN_BAKED_HARNESSES: root };
  const other = await asked(env, {}, async (found) => { throw new OpenCodePinMismatch("binary_sha256", "aa", "bb", found.path); });
  assert.match(other.refused, /can't be used \(its binary is not the pinned build: its binary sha256 is bb, not aa\)/);
  const broken = await asked(env, {}, async (found) => { throw new Error(`${found.path} could not be run`); });
  assert.match(broken.refused, /can't be used \(its binary could not be checked\)/);
  for (const { refused, run } of [other, broken]) assert.deepEqual([refused.includes(root), run], [false, undefined]);
});

const ANSWERED = { end: { status: "completed" }, text: "Baked.", requests: 1 };

/** A proxy that lets nothing out and keeps what was asked of it. */
async function outside(t) {
  const reached = [];
  const server = createServer((req, res) => (reached.push(`${req.method} ${req.url}`), res.writeHead(502).end()));
  server.on("connect", (req, socket) => (reached.push(`CONNECT ${req.url}`), socket.on("error", () => {}), socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  return { reached, env: { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" } };
}

const realBake = (dir) => bake(dir, packages({ [real.pkg]: real.path }));

test("the pinned OpenCode starts from the image's install, exec-only, answers on an API-only server, and asks nothing of any host but its model's", { skip: noReal || noStub, timeout: 120_000 }, async (t) => {
  const dir = scratch(t);
  const { root, at } = await realBake(dir);
  const binary = join(at, "node_modules", real.pkg, "bin", "opencode");
  assert.equal(lstatSync(binary).mode & 0o7777, 0o711);
  const { reached, env } = await outside(t);
  const started = [];
  const confine = ({ command, args }) => {
    started.push(...[command, ...args].filter((word) => word.endsWith("/opencode")));
    return { command: "env", args: [...Object.entries(env).map(([name, value]) => `${name}=${value}`), command, ...args] };
  };
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  assert.deepEqual(await bakedTurn({ AGENTRUN_BAKED_HARNESSES: root }, { confine }, cwd), ANSWERED);
  assert.deepEqual([...new Set(started)], [binary], "the image's OpenCode is the one that ran");
  assert.deepEqual(reached, []);
  // The proxy does hear OpenCode when it reaches out: its own refresh of its model list.
  const home = join(dir, "home");
  mkdirSync(home);
  const refresh = spawn(binary, ["models", "--refresh"], { env: { PATH: process.env.PATH, HOME: home, ...env }, stdio: "ignore" });
  const ended = new Promise((resolve) => refresh.on("close", resolve));
  for (const end = Date.now() + 30_000; Date.now() < end && reached.length === 0 && refresh.exitCode === null; ) await sleep(20);
  refresh.kill("SIGKILL");
  await ended;
  assert.ok(reached.length > 0, "the proxy heard nothing even of a refresh");
});

const asRoot = process.getuid?.() === 0 && process.env.AGENTRUN_TEST_WRITES_ETC === "1" ? false : "lays root's files, writes /etc/agentrun and takes the network away: run as root on a throwaway machine with AGENTRUN_TEST_WRITES_ETC=1";
const RUNNER = Number(process.env.SUDO_UID ?? 1000);
/** A run's own user, in the runner's group so that it can read this checkout. */
const SLOT = RUNNER + 5000;

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const LOOK = `
const { runnerHarnessLook } = await import(${JSON.stringify(DIST)} + "runner/harness-look.js");
const { harnessOf } = await import(${JSON.stringify(DIST)} + "harness-table.js");
console.log(JSON.stringify(await runnerHarnessLook(harnessOf({}, "opencode"), JSON.parse(process.argv.at(-1)), {}, ${SLOT})));
`;
const RUN = `
import { accessSync, constants } from "node:fs";
import { networkInterfaces } from "node:os";
const [dist, fixture, look, claim, cwd] = process.argv.slice(1);
const { heldHarnessLook } = await import(dist + "runner/harness-look.js");
const { IMAGE_INSTALLS } = await import(dist + "harness-install.js");
const { openCodeInstallPins } = await import(dist + "adapters.js");
const { found } = heldHarnessLook(JSON.parse(look), JSON.parse(claim), IMAGE_INSTALLS.opencode, await openCodeInstallPins(), {});
const { bakedTurn } = await import(fixture);
let readable = true;
try { accessSync(process.env.PROBE_BINARY, constants.R_OK); } catch { readable = false; }
const out = { uid: process.getuid(), networks: Object.keys(networkInterfaces()), readable, at: found?.at ?? found, turn: await bakedTurn({}, { installRoot: found.at }, cwd) };
console.log(JSON.stringify(out));
process.exit(0);
`;

test("a run of a user of its own, with no network but loopback, runs the root's OpenCode it can't read, held to its runner's look", { skip: asRoot, timeout: 120_000 }, async (t) => {
  assert.ok(real?.pkg, "no pinned OpenCode platform package here");
  const dir = scratch(t, "/ocb-");
  chmodSync(dir, 0o755);
  const { root, at } = await realBake(dir);
  mkdirSync(dirname(ROOT_FILE), { recursive: true, mode: 0o755 });
  rmSync(ROOT_FILE, { force: true });
  writeFileSync(ROOT_FILE, `${root}\n`, { mode: 0o444 });
  t.after(() => rmSync(ROOT_FILE, { force: true }));
  const binary = join(at, "node_modules", real.pkg, "bin", "opencode");
  const cwd = join(dir, "work");
  mkdirSync(cwd, { mode: 0o700 });
  chownSync(cwd, SLOT, RUNNER);
  const claim = JSON.stringify({ runId: "run-baked-opencode", epoch: 1 });
  const env = { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, AGENTRUN_MODEL_PROXY_PEER_CHECK: "enforce", PROBE_BINARY: binary };
  const last = (run, who) => {
    assert.equal(run.status, 0, `${who} failed: ${run.stderr}`);
    return run.stdout.trim().split("\n").at(-1);
  };
  const look = last(spawnSync(process.execPath, ["--input-type=module", "-e", LOOK, claim], { uid: RUNNER, gid: RUNNER, env, encoding: "utf8" }), "the runner's look");
  assert.equal(JSON.parse(look).baked?.at, at, look);
  const run = spawnSync("unshare", ["--net", "sh", "-c", 'ip link set lo up && u=$0 g=$1 && shift && exec setpriv --reuid "$u" --regid "$g" --clear-groups "$@"', String(SLOT), String(RUNNER), process.execPath, "--input-type=module", "-e", RUN, DIST, fileURLToPath(new URL("./fixtures/opencode-baked-turn.mjs", import.meta.url)), look, claim, cwd], { env, cwd, encoding: "utf8", timeout: 100_000 });
  assert.deepEqual(JSON.parse(last(run, "the run")), { uid: SLOT, networks: ["lo"], readable: false, at, turn: ANSWERED });
  if (PINS.platform === "linux-x64") assert.equal(JSON.parse(readFileSync(install.bakedSealOf(at), "utf8")).execOnly[`node_modules/${real.pkg}/bin/opencode`].sha256, OPENCODE_BINARY_SHA256[real.pkg]);
});
