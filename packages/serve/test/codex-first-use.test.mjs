// Codex installs itself on first use, as Claude Code does (harness-install.ts): a codex run on a server whose data holds no
// Codex installs the pinned @openai/codex, with this platform's binary (its optional package, an npm alias), from npm into
// <data>/harnesses/codex, by the lock AgentRun ships, and runs once it is in. The registry is a fake on loopback
// (fake-npm.mjs). The first run and the run under a config that omits optional packages install the pinned binary itself
// (this checkout's, in the registry's tarball) and run it: the process that asks the model is that binary, inside the
// data's tree, at the pin's sha256. The others install a stub binary and run agentrun-harness-codex's stand-in for its
// app-server instead.
//
// Without the pinned binary here the runs of it skip; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) they fail.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { tmpdir } from "node:os";
import { CODEX_BINARY_SHA256, CODEX_NPM_INTEGRITY, CODEX_VERSION } from "@parcha/agentrun-harness-codex";
import { codexPins } from "../dist/adapters.js";
import { bakedDirOf, HARNESS_INSTALLS, installDirOf, installMarkOf, sealBake } from "../dist/harness-install.js";
import { codexTarget, findCodex } from "../../run-adapters-codex/dist/binary.js";
import { verifyCodexBinary } from "../../run-adapters-codex/dist/verify.js";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { descendants, fakeNpmRegistry, npmOn, npmTarball, until } from "./fake-npm.mjs";

const CODEX = "@openai/codex";
const PIN = "0.174.0";
const LATER = "0.175.0";
const INSTALLING = "Installing Codex (first use)…";
const TARGET = codexTarget();
const PLATFORM = TARGET ? `${CODEX}-${TARGET.pkg}` : undefined;
const skip = !TARGET && "Codex ships no binary for this platform";
/** This checkout's pinned Codex binary, which the runs of it install from the registry. */
const found = findCodex();
const pinned = verifyCodexBinary(found);
const skipReal = skip || (pinned instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? `no pinned Codex binary here: ${pinned.message}` : false);
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;

/** The launcher's version as installed in the data's harnesses, or undefined. */
const installedIn = (data) => {
  try {
    return JSON.parse(readFileSync(join(data, "harnesses", "codex", "node_modules", ...CODEX.split("/"), "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
};
/** The platform binary an install under the data's harnesses holds. */
const binaryIn = (data) => join(data, "harnesses", "codex", "node_modules", ...PLATFORM.split("/"), "vendor", TARGET.target, "bin", "codex");

/** Codex's launcher at the pin (its platform package an optional npm alias, as Codex's own is), a later launcher the
 *  registry calls latest (its tarball missing, so an install that took it fails), and this platform's package with
 *  `binary`: the pinned binary, put in whole, or a stub file (the stand-in runs, never it). Each made once per file. */
const made = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-codex-registry-"));
after(() => rmSync(made, { recursive: true, force: true }));
const launcher = (version) => ({ name: CODEX, version, bin: { codex: "bin/codex.js" }, optionalDependencies: { [PLATFORM]: `npm:${CODEX}@${version}-${TARGET?.pkg}` } });
const platformManifest = { name: CODEX, version: `${PIN}-${TARGET?.pkg}`, os: [process.platform], cpu: [process.arch] };
const STUB = "#!/bin/sh\necho codex-cli 0.174.0\n";
/** The pinned binary's code-mode host beside it, as the published package has it (the adapter checks its sha256 too):
 *  this checkout's, put in whole: the real host in bin/, never a jail wrapper an install put where Codex looks first.
 *  A stub binary gets none. */
const hostBeside = (binary) => typeof binary === "string" ? {} : { [`vendor/${TARGET.target}/bin/codex-code-mode-host`]: { link: join(dirname(realpathSync(binary.link)), "codex-code-mode-host") } };
const packageSets = new Map();
const packagesWith = (binary) => {
  if (!TARGET) return {};
  const key = typeof binary === "string" ? "stub" : "pinned";
  if (!packageSets.has(key))
    packageSets.set(key, {
      [CODEX]: {
        latest: LATER,
        versions: {
          [PIN]: { manifest: launcher(PIN), ...npmTarball(made, `${key}-${CODEX}-${PIN}`, { "package.json": JSON.stringify(launcher(PIN)), "bin/codex.js": "#!/usr/bin/env node\n" }) },
          [LATER]: { manifest: launcher(LATER), file: join(made, "missing.tgz"), integrity: "sha512-AAAA" },
          [`${PIN}-${TARGET.pkg}`]: { manifest: platformManifest, ...npmTarball(made, `${key}-${CODEX}-${PIN}-${TARGET.pkg}`, { "package.json": JSON.stringify(platformManifest), [`vendor/${TARGET.target}/bin/codex`]: binary, ...hostBeside(binary) }) },
        },
      },
    });
  return packageSets.get(key);
};

const gatewayEnv = (origin) => ({ AGENT_MODEL_BASE_URL: origin, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: GATEWAY_KEY, AGENT_MODEL_PRICE: "1,2,0.5" });

/** serve's gateway, on loopback: each Responses request answered at once, "Codex answered." `asked(req)`, before it
 *  answers: what the test wants to know while the process that asks is alive. */
async function gateway(t, asked = () => undefined) {
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !/\/responses$/.test(req.url ?? "")) return void res.writeHead(404).end();
    for await (const _ of req);
    await asked(req);
    // The stream real Codex 0.164 answers from (openrouter-effort.test.mjs' shape), each event named on an `event:` line,
    // then `[DONE]`, which the stand-in reads to its end.
    const usage = { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1100 };
    const message = { type: "message", role: "assistant", id: "msg_1", status: "completed", content: [{ type: "output_text", text: "Codex answered.", annotations: [] }] };
    const events = [
      { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress" } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Codex answered." },
      { type: "response.output_item.done", output_index: 0, item: message },
      { type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", output: [message], usage } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** The executables of this test's processes, by where they run from (their /proc exe, links resolved). */
async function running() {
  const exes = [];
  for (const pid of await descendants()) {
    try {
      exes.push(realpathSync(readlinkSync(`/proc/${pid}/exe`)));
    } catch {}
  }
  return exes;
}

/** A server whose data holds no Codex (`data`, else a fresh directory), its npm on `registry` and installing by its lock,
 *  its model the gateway, with an agent on codex. Codex's process is the stand-in, or with `real` the binary the install
 *  lands, whose processes the gateway records (`exes`) as each request comes. */
async function codexServe(t, registry, { data, npm = {}, agentToo = true, real = false } = {}) {
  const exes = [];
  const origin = await gateway(t, real ? async () => void exes.push(...(await running())) : undefined);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  for (const name of ["AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN", "CODEX_BIN"]) delete process.env[name];
  if (!real) {
    const standIn = join(await scratch(t), "codex-stand-in.mjs");
    await copyStandIn(standIn);
    Object.assign(process.env, { AGENTRUN_CODEX_STANDIN: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }) });
  }
  Object.assign(process.env, gatewayEnv(origin));
  await npmOn(t, registry, npm);
  const served = await serve(t, { faux: undefined, harnesses: false, harnessLocks: { codex: registry.lock }, ...(data ? { data } : {}) });
  if (agentToo) assert.equal((await served.api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  return { ...served, exes };
}

/** The run that installed Codex ran the binary it installed, after its check: the process that asked the model runs from
 *  the data's tree, that file is the pin's sha256, and no Codex from beside the server ran. */
async function ranInstalled(api, runId, data, exes) {
  const installed = binaryIn(data);
  assert.equal(createHash("sha256").update(readFileSync(installed)).digest("hex"), CODEX_BINARY_SHA256[TARGET.target], "the installed binary is the pinned build");
  assert.ok(exes.includes(realpathSync(installed)), `the process that asked the model runs ${installed}: ${JSON.stringify([...new Set(exes)])}`);
  assert.ok(!exes.includes(realpathSync(found.path)), "never the Codex beside the server");
  assert.equal((await api("GET", `/runs/${runId}`)).body.result?.final_answer, "Codex answered.", "the answer came through that process");
}

const registryFor = (t, binary = STUB) => fakeNpmRegistry(t, packagesWith(binary), { [CODEX]: PIN });
const pinnedBinary = () => ({ link: found.path });

test("AgentRun ships Codex's install lock: the launcher at the pin, its platform packages, every package by sha512", () => {
  const file = new URL("../harnesses/codex/package-lock.json", import.meta.url);
  assert.ok(existsSync(file), "serve ships harnesses/codex/package-lock.json");
  const lock = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(lock.packages[""].dependencies, { [CODEX]: CODEX_VERSION }, "the root names Codex at the pin, and nothing else");
  assert.deepEqual(JSON.parse(readFileSync(new URL("../harnesses/codex/package.json", import.meta.url), "utf8")).dependencies, { [CODEX]: CODEX_VERSION });
  assert.equal(lock.packages[`node_modules/${CODEX}`].version, CODEX_VERSION);
  if (PLATFORM) assert.equal(lock.packages[`node_modules/${PLATFORM}`]?.version, `${CODEX_VERSION}-${TARGET.pkg}`, "this platform's binary package");
  assert.deepEqual(Object.entries(lock.packages).filter(([path, entry]) => path && !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity ?? "")).map(([path]) => path), [], "every package by its sha512");
});

/** Each package of `lock` whose sha512 is not the one the Codex adapter pins (CODEX_NPM_INTEGRITY), and each pinned
 *  package the lock does not hold: npm holds each tarball to the lock, so the lock must hold the pin. */
const driftFromPin = (lock) => {
  const held = Object.fromEntries(Object.entries(lock.packages).filter(([path]) => path).map(([path, entry]) => [path.replace(/^node_modules\//, ""), entry.integrity]));
  return [
    ...Object.entries(held).filter(([name, integrity]) => CODEX_NPM_INTEGRITY[name] !== integrity).map(([name]) => `${name}: not the pinned sha512`),
    ...Object.keys(CODEX_NPM_INTEGRITY).filter((name) => !(name in held)).map((name) => `${name}: pinned, not in the lock`),
  ];
};

test("the install lock AgentRun ships for Codex holds exactly the tarballs the adapter pins: each package's sha512 is CODEX_NPM_INTEGRITY's, and a lock that drifts from it is caught", () => {
  const lock = JSON.parse(readFileSync(new URL("../harnesses/codex/package-lock.json", import.meta.url), "utf8"));
  assert.deepEqual(driftFromPin(lock), [], "the shipped lock is the pin");
  // A lock edited or regenerated to point at another tarball, or to drop a platform: caught here, before npm ci trusts it.
  const tampered = structuredClone(lock);
  tampered.packages[`node_modules/${CODEX}`].integrity = `sha512-${"A".repeat(86)}==`;
  delete tampered.packages["node_modules/@openai/codex-linux-arm64"];
  assert.deepEqual(driftFromPin(tampered), [`${CODEX}: not the pinned sha512`, "@openai/codex-linux-arm64: pinned, not in the lock"]);
});

test("an API-only save and claim use the sealed binary directly, even after a refused image and a fresh mount", { timeout: 180_000, skip: skipReal }, async (t) => {
  const top = await scratch(t);
  const root = join(top, "image");
  const data = join(top, "data");
  const dir = installDirOf(data, "codex");
  const entry = HARNESS_INSTALLS.codex;
  const pins = await codexPins();
  const at = bakedDirOf(root, entry.id, pins);
  const binary = join(at, "node_modules", PLATFORM, "vendor", pins.target, "bin", "codex");
  mkdirSync(dirname(binary), { recursive: true });
  mkdirSync(join(at, "node_modules", CODEX));
  for (const [name, version] of [[CODEX, PIN], [PLATFORM, `${PIN}-${pins.platform}`]]) {
    writeFileSync(join(at, "node_modules", name, "package.json"), JSON.stringify({ version }));
  }
  copyFileSync(found.path, binary);
  copyFileSync(join(dirname(realpathSync(found.path)), "codex-code-mode-host"), join(dirname(binary), "codex-code-mode-host"));
  copyFileSync(entry.lock, join(at, "package-lock.json"));
  chmodSync(join(at, "package-lock.json"), 0o644);
  await sealBake(entry, at, pins);
  const exes = [];
  const origin = await gateway(t, process.platform === "linux" ? async () => void exes.push(...await running()) : undefined);
  const asked = join(top, "asked");
  const npm = join(top, "npm-cli.js");
  writeFileSync(npm, `require("node:fs").writeFileSync(${JSON.stringify(asked)}, "asked"); process.exit(1)`);
  withEnv(t, { AGENTRUN_BAKED_HARNESSES: root, AGENTRUN_API_ONLY: "1", npm_execpath: npm, ...gatewayEnv(origin) }, ["AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN", "CODEX_BIN"]);
  const lines = [];
  const start = () => serve(t, { data, apiOnly: true, faux: undefined, harnesses: false, log: (line) => lines.push(line) });
  const run = async ({ api }) => {
    const started = await api("POST", "/runs", {
      external: { source: "backend", kind: "expert", id: "coder", version: 1 },
      definition: { name: "Coder", instructions: "Answer.", harness: "codex", tools: [] },
      input: { content: "Answer." },
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const { last } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    assert.ok(last.final);
    return (await api("GET", `/runs/${started.body.run_id}`)).body;
  };
  const ranFromImage = async (server) => {
    exes.length = 0;
    const completed = await run(server);
    assert.equal(completed.status, "completed");
    assert.equal(completed.result?.final_answer, "Codex answered.");
    // Only Linux exposes the running executable through /proc. Compare canonical paths on every start.
    if (process.platform === "linux") {
      assert.ok(exes.includes(realpathSync(binary)));
      assert.ok(!exes.includes(realpathSync(found.path)));
    }
    assert.ok(!existsSync(asked));
  };
  const noLink = () => assert.equal(lstatSync(dir, { throwIfNoEntry: false }), undefined);
  const healthyStart = async () => {
    lines.length = 0;
    const server = await start();
    const offer = (await server.api("GET", "/capabilities")).body.harnesses.find((h) => h.id === "codex");
    assert.equal(offer.available, true, JSON.stringify(offer));
    assert.equal(offer.installs, undefined);
    await ranFromImage(server);
    noLink();
    assert.ok(!lines.some((line) => line.includes("harness_install_failed")));
    return server;
  };
  const healthy = await healthyStart();
  // An older writer still serving this volume can recreate a link. The running server ignores it.
  mkdirSync(dirname(dir), { recursive: true });
  symlinkSync(at, dir);
  await ranFromImage(healthy);
  await healthy.stop();

  const temporary = join(dirname(dir), `.codex-link-${randomUUID()}`);
  const old = installDirOf(data, "claude-agent");
  const real = installDirOf(data, "other");
  mkdirSync(real);
  writeFileSync(join(real, "keep"), "installed");
  symlinkSync(at, temporary);
  symlinkSync(join(root, "old-pin"), old);
  // Only links still on the volume can carry a mount's permission rewrite into this image.
  const mount = () => {
    for (const path of [dir, temporary]) if (existsSync(path)) chmodSync(path, 0o2775);
  };
  mount();
  const snapshot = () => [at, binary, real, join(real, "keep")].map((path) => {
    const { mode, ctimeNs } = lstatSync(path, { bigint: true });
    return [mode, ctimeNs, path === real || path === at ? readdirSync(path) : createHash("sha256").update(readFileSync(path)).digest("hex")];
  });
  const before = snapshot();
  lines.length = 0;
  const damaged = await start();
  for (const harness of ["codex", "claude-agent"]) {
    await until("cleanup confirmed without an install or save", () => lines.some((line) => line.includes("event=harness_links_clean ") && line.includes(`harness=${harness}`)), 10_000);
  }
  for (const path of [dir, temporary, old]) assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
  const refused = await run(damaged);
  assert.equal(refused.status, "failed");
  assert.match(JSON.stringify(refused.error), /Permissions changed.*1 file or directory/);
  await damaged.stop();
  assert.deepEqual(snapshot(), before);
  // A fresh container supplies a pristine copy of the same sealed install.
  renameSync(at, `${at}-damaged`);
  cpSync(`${at}-damaged`, at, { recursive: true });
  chmodSync(at, 0o555);
  mount();
  const fresh = await healthyStart();
  await fresh.stop();
  noLink();
  assert.ok(!existsSync(asked));
});

test("the first codex run installs exactly 0.174.0, with this platform's binary, into <data>/harnesses/codex, and runs that binary once it is in", { timeout: 300_000, skip: skipReal }, async (t) => {
  assert.equal(CODEX_VERSION, PIN);
  const registry = await registryFor(t, pinnedBinary());
  const { api, data, exes } = await codexServe(t, registry, { real: true });
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { rows, last } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 240_000 });
  assert.equal(installedIn(data), PIN, "Codex is installed in <data>/harnesses/codex, at the pin, not the registry's latest");
  assert.ok(existsSync(binaryIn(data)), "with this platform's binary");
  assert.equal(last.status, "completed", JSON.stringify(rows.slice(-3)));
  await ranInstalled(api, run.body.run_id, data, exes);
  assert.equal(registry.tarballs(CODEX).filter((hit) => hit.includes(`/${PIN}.tgz`)).length, 1, "the launcher fetched once");
});

test("a second codex run doesn't reinstall: on the same data, after a restart, no registry request", { timeout: 300_000, skip }, async (t) => {
  const registry = await registryFor(t);
  const data = join(await scratch(t), "agents");
  const first = await codexServe(t, registry, { data });
  // The stand-in's claim installs nothing itself: it waits for an install it finds running, by that install's mark, or
  // finds Codex in. The install is the agent save's, started asynchronously, so its mark may not be written yet when the
  // run's claim looks: the run starts once the claim would read one or the other.
  await until("the save-triggered Codex install is marked running, or Codex is in", () => existsSync(installMarkOf(installDirOf(data, "codex"))) || installedIn(data) === PIN, 60_000);
  const run = await first.api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal((await follow(first.api, run.body.run_id, ["completed", "failed"], { deadlineMs: 240_000 })).last.status, "completed");
  assert.equal(installedIn(data), PIN, "the first run installed Codex");
  await first.close();
  const asked = registry.hits.length;
  const second = await serve(t, { faux: undefined, harnesses: false, harnessLocks: { codex: registry.lock }, data });
  t.after(() => second.close());
  const again = await second.api("POST", "/agents/coder/runs", { input: { content: "Say what you did again." } });
  assert.equal((await follow(second.api, again.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 })).last.status, "completed");
  assert.deepEqual(registry.hits.slice(asked).filter((hit) => hit !== "/"), [], "no registry request for the second run");
  await second.close();
});

test("a person's npm config that omits optional packages still installs Codex's platform binary, and the run runs it", { timeout: 300_000, skip: skipReal }, async (t) => {
  const registry = await registryFor(t, pinnedBinary());
  const { api, data, exes } = await codexServe(t, registry, { npm: { omit: "optional" }, real: true });
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  const { rows, last } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 240_000 });
  assert.ok(existsSync(binaryIn(data)), "the binary's optional package is installed");
  assert.equal(last.status, "completed", JSON.stringify(rows.slice(-3)));
  await ranInstalled(api, run.body.run_id, data, exes);
});

test("capabilities say codex installs on first use until it is installed, and the waiting run reads that it installs", { timeout: 300_000, skip }, async (t) => {
  const registry = await registryFor(t);
  registry.hold(CODEX);
  const { api } = await codexServe(t, registry);
  const offer = async () => (await api("GET", "/capabilities")).body.harnesses.find((h) => h.id === "codex");
  const before = await offer();
  assert.equal(before.installs, "on_first_use", JSON.stringify(before));
  assert.equal(before.available, true, JSON.stringify(before));
  // A stand-in starts no install of its own. The save starts one asynchronously:
  // wait until it reaches the held registry before asking this run to wait on it.
  await until("the save-triggered Codex install reaches the held registry", () => registry.tarballs(CODEX).length > 0, 60_000);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  await until("the run reads that it installs Codex", async () => (await api("GET", `/runs/${run.body.run_id}/timeline`)).body.rows?.some((r) => r.kind === "phase" && r.summary === INSTALLING), 60_000);
  registry.release(CODEX);
  assert.equal((await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 240_000 })).last.status, "completed");
  const after = await until("capabilities no longer say it installs", async () => ((await offer()).installs === undefined ? offer() : undefined), 30_000);
  assert.equal(after.available, true);
});
