// A Mode 2 claim run in a process of its own (run-child-host.ts childLoops) begins its Archil claim (archil-claim.ts: the
// server's Archil settings, its key, the run's disk read at Archil) as soon as its runner has read the claim, beside its
// keys, its slot, its viewer, its tracing and its scratch, not after them at its inputs: the disk's read at Archil is one
// round trip on the way to the run's process. The one claim begun is the one its inputs and its process use: the run's
// disk is read at Archil once a claim, and it is released with the claim. No mount credential is minted for it there:
// that waits for the first use of one.
//
// Over the control fake (archil-control-fake.mjs, a fetch with no port) and the in-memory disk: no call leaves this
// machine.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

// No host model setting or model key from this process reaches the run below: its model is the loopback gateway's.
for (const name of Object.keys(process.env)) if (/^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_|ARCHIL_)/.test(name)) delete process.env[name];

const { openSqliteStore, sealRunLaunch } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { computerForClaim, ARCHIL_API_KEY_ROW } = await import("../dist/workspace/index.js");
const { childLoop, childLoops } = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { agentDiskKey, agentDiskOf, runDiskKept, saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { FAL_PRICING_PATH } = await import("../dist/fal-gateway.js");

const RUN = "run-1";
const AGENT = "agent-1";
const SEAL_KEY = Buffer.alloc(32, 9);
const DISK = { diskId: "dsk-0000000000000e01", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
after(closeOpenSessions);

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test("a Mode 2 claim reads its run's disk at Archil while its runner still makes the claim's other steps, once, and mints nothing there", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "archil-claim-early-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const lines = [];
  const viewer = Promise.withResolvers();
  const log = (line) => {
    lines.push(line);
    if (line.includes("step=runner.viewer")) viewer.resolve(true);
  };
  const gw = await startFauxGateway({ text: "done" });
  const control = archilControlFetch({ region: DISK.region, strict: true, disks: [{ id: DISK.diskId, name: "agent-disk" }] });
  const disk = new FakeArchilDisk();
  disk.id = DISK.diskId;
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: AGENT, name: "Early" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: [] } });
  await putSealedKey(server, SEAL_KEY, "ANTHROPIC_API_KEY", "fake-test-key-archil-claim-early-0001");
  await saveArchilSettings(server, DISK);
  await storeAgentDisk(server, AGENT, { diskId: DISK.diskId });
  await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-archil-claim-early-0002"));
  await server.runs.create({ id: RUN, agentId: AGENT, revisionId: "rev-1" }, { body: { input: { content: "Say done." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });
  await server.flush?.();
  const diskRead = (one) => one.method === "GET" && one.path === `/api/disks/${DISK.diskId}`;
  let overlapped = false;
  const fetch = async (input, init) => {
    const response = await control.fetch(input, init);
    if (diskRead({ method: init?.method ?? "GET", path: new URL(input).pathname })) {
      overlapped = await Promise.race([viewer.promise, new Promise((resolve) => setTimeout(() => resolve(false), 5_000).unref())]);
    }
    return response;
  };
  // The claim's tracing (a step before its inputs) is read only once the run's disk was read at Archil, or after 5 s
  // with it still unread: a claim that reads the disk at its inputs, after its tracing, reads it late.
  let early;
  const tracing = Promise.race([
    control.seen(diskRead).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 5_000)),
  ]).then((seen) => {
    early = seen;
    return undefined;
  });
  const env = { PATH: process.env.PATH, TMPDIR: dir, ANTHROPIC_BASE_URL: gw.url, AGENTRUN_TELEMETRY: "0", NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
  const computerDeps = { kinds: KINDS, providers: {}, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log };
  let disks = 0;
  /** What the claim made its disk's client with: its key, which the claim's release takes back. */
  const made = [];
  const deps = {
    env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf, computerForClaim, computerDeps, log,
    mountControl: { baseUrl: control.baseUrl, fetch },
    makeArchilDisk: (options) => (disks += 1, made.push(options), disk),
  };
  const createLoop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log, tracing });
  runner = startRunner({ store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 60_000, stopMarginMs: 5_000, createLoop });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && now;
  }, "the run rests");
  assert.equal(row.state, "ended", lines.slice(-30).join("\n"));
  assert.equal(early, true, "the runner started the disk read before tracing completed");
  assert.equal(overlapped, true, "the runner reached its viewer while the disk read was still pending");
  assert.equal(control.requests.filter(diskRead).length, 1, `the run's disk read at Archil once for the claim: ${JSON.stringify(control.requests.map((one) => `${one.method} ${one.path}`))}`);
  assert.equal(disks, 1, "one disk client made for the claim");
  assert.deepEqual(control.requests.filter((one) => one.method === "POST"), [], "no mount credential minted (and no disk made) for a run with no computer");
  // The claim begun early is released with the claim: its disk's key is taken back at the run's end.
  const released = await until(() => {
    try {
      made[0].key();
      return false;
    } catch (error) {
      return error;
    }
  }, "the claim's Archil keys released", 10_000);
  assert.match(released.message, /released/);
});

test("a Mode 2 claim handed back before its inputs releases the early disk read", { timeout: 15_000 }, async (t) => {
  const data = mkdtempSync(join(tmpdir(), "archil-claim-handback-"));
  const store = await openSqliteStore({ dataDir: data, role: "server" });
  t.after(async () => {
    await store.close();
    rmSync(data, { recursive: true, force: true });
  });
  await store.agents.create({ id: AGENT, name: "Early" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: [] } });
  await putSealedKey(store, SEAL_KEY, "ANTHROPIC_API_KEY", "fake-test-key-archil-handback-model");
  await saveArchilSettings(store, DISK);
  await storeAgentDisk(store, AGENT, { diskId: DISK.diskId });
  await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-archil-claim-handback"));
  await store.runs.create({ id: RUN, agentId: AGENT, revisionId: "rev-1" }, { body: { input: { content: "Say done." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 60_000 });
  assert.ok(claim);

  const control = archilControlFetch({ region: DISK.region, strict: true, disks: [{ id: DISK.diskId, name: "agent-disk" }] });
  const read = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const fetch = async (input, init) => {
    const response = await control.fetch(input, init);
    if (new URL(input).pathname !== `/api/disks/${DISK.diskId}`) return response;
    read.resolve();
    return new Promise((_resolve, reject) => {
      const cancel = () => {
        aborted.resolve();
        reject(init.signal.reason);
      };
      if (init.signal.aborted) cancel();
      else init.signal.addEventListener("abort", cancel, { once: true });
    });
  };
  const deps = {
    data, store, sealKey: SEAL_KEY, env: { AGENTRUN_TELEMETRY: "0" }, routeOf,
    computerForClaim: async () => { throw new Error("the computer must not start"); },
    mountControl: { baseUrl: control.baseUrl, fetch },
    makeArchilDisk: () => assert.fail("a claim turned away at its slot has no disk client"),
  };
  const slots = { take: async () => { await read.promise; return undefined; } };
  const loop = childLoop({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {} }, slots, {
    signal: new AbortController().signal, journal: (current) => store.journal(current), flush: async () => {},
    delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  }, undefined);
  assert.deepEqual(await loop.start(claim), { state: "interrupted", unstarted: true });
  await aborted.promise;
  assert.deepEqual(control.requests.map((request) => request.method), ["GET"]);
  assert.equal(await runDiskKept(store, RUN), undefined, "the abandoned read wrote no run binding");
  assert.deepEqual(await store.settings.get(agentDiskKey(AGENT)), { diskId: DISK.diskId }, "the agent's disk record is unchanged");
  assert.deepEqual(await agentDiskOf(store, AGENT), { diskId: DISK.diskId, region: DISK.region, scope: { kind: "agent", id: AGENT } });
});

test("a runner that closes while a Mode 2 run's first disk is still being made hands the run back, never fails it", { timeout: 60_000 }, async (t) => {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "archil-claim-close-"));
  const store = await openSqliteStore({ dataDir: data, role: "server" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    rmSync(data, { recursive: true, force: true });
  });
  // The agent has no disk yet: its run's inputs make one at Archil, then poll it while it reads `creating`.
  await store.agents.create({ id: AGENT, name: "Early" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: [] } });
  await putSealedKey(store, SEAL_KEY, "ANTHROPIC_API_KEY", "fake-test-key-archil-close-model");
  await saveArchilSettings(store, DISK);
  await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-archil-claim-close"));
  await store.runs.create({ id: RUN, agentId: AGENT, revisionId: "rev-1" }, { body: { input: { content: "Say done." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });

  const control = archilControlFetch({ region: DISK.region, strict: false, disks: [] });
  // The made disk's first availability poll is held: the disk still reads `creating` when the runner closes.
  const polled = Promise.withResolvers();
  const released = Promise.withResolvers();
  let held = false;
  const fetch = async (input, init = {}) => {
    const { pathname } = new URL(input);
    if (!held && (init.method ?? "GET") === "GET" && /^\/api\/disks\/[^/]+$/.test(pathname)) {
      held = true;
      polled.resolve();
      await released.promise;
    }
    return control.fetch(input, init);
  };
  const lines = [];
  const deps = {
    data, store, sealKey: SEAL_KEY, env: { AGENTRUN_TELEMETRY: "0", PATH: process.env.PATH }, routeOf,
    computerForClaim: async () => { throw new Error("the computer must not start"); },
    mountControl: { baseUrl: control.baseUrl, fetch },
    makeArchilDisk: (options) => Object.assign(new FakeArchilDisk(), { id: options.disk }),
  };
  const createLoop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: (line) => lines.push(line), subreaper: false, argv: [process.execPath, "-e", ""] });
  runner = startRunner({ store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 60_000, stopMarginMs: 2_000, createLoop });
  await polled.promise;
  // The runner's close (its SIGTERM's drain) lands while the disk is still being made.
  const closing = runner.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  released.resolve();
  await closing;
  runner = undefined;

  const row = await store.runs.get(RUN);
  assert.notEqual(row.state, "failed", `a closing runner hands the run back: ${JSON.stringify(row)}\n${lines.slice(-20).join("\n")}`);
  assert.equal(row.runner, null, "the run is no runner's: another may claim it");
  assert.equal(await runDiskKept(store, RUN), undefined, "the handed-back claim bound no disk to the run");
});

for (const [model, placement] of [
  ["fal-ai/flux/schnell", ""],
  ["kling/v4.5-preview/image-to-video", "workspace=aws-us-east-1,agent=aws-us-east-1"],
]) test(`an isolated fal call on a legacy agent disk reads only the disk id for ${model}`, { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "archil-fal-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const lines = [];
  const log = (line) => lines.push(line);
  const control = archilControlFetch({ region: DISK.region, strict: true, disks: [{ id: DISK.diskId, name: "agent-disk" }] });
  const disk = new FakeArchilDisk();
  disk.id = DISK.diskId;
  let asked = false;
  const gw = await startFauxGateway({
    call(request) {
      if (!asked && request.path.endsWith("/v1/messages")) {
        asked = true;
        return { name: "fal", input: { model, input: { prompt: "A teapot." } } };
      }
    },
    text: "Done.",
  });
  const calls = [];
  const request_id = "00000000-0000-4000-8000-0000000000a1";
  const result = "/fal-requests/" + model.split("/").slice(0, 2).join("/") + "/requests/" + request_id;
  const front = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = req.url.split("?")[0];
    if (path.startsWith("/fal-")) {
      calls.push([req.method, path]);
      const body = req.method === "POST" ? { request_id } : path.endsWith("/status") ? { status: "COMPLETED" } : { seed: 7 };
      res.writeHead(200, { "content-type": "application/json", "x-litellm-response-cost": req.method === "POST" ? "0.35" : "0" });
      res.end(JSON.stringify(body));
      return;
    }
    const answer = await fetch(gw.url + req.url, { method: req.method, headers: { "content-type": "application/json" }, body: req.method === "POST" ? Buffer.concat(chunks) : undefined });
    res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise(resolve => front.listen(0, "127.0.0.1", resolve));
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    front.closeAllConnections();
    await new Promise(resolve => front.close(resolve));
    await gw.close();
    await store.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + front.address().port;
  const env = {
    PATH: process.env.PATH, TMPDIR: dir, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1", AGENTRUN_TELEMETRY: "0",
    AGENTRUN_ARCHIL_REGION: DISK.region, ...(placement ? { AGENTRUN_ARCHIL_PLACEMENT: placement } : {}),
    AGENT_MODEL_BASE_URL: origin, AGENT_MODEL: "claude-sonnet-5-5", AGENT_FAL_PRICES: JSON.stringify({ [model]: 0.35 }),
    // The run's process reads fal's input schema from a fixed answer, never fal.ai.
    NODE_OPTIONS: `--import=${new URL("./fixtures/fal-openapi-offline.mjs", import.meta.url).href}`,
  };
  await server.agents.create({ id: AGENT, name: "Picture" }, { id: "rev-1", kind: "agentic", body: {
    instructions: "Draw.", tools: ["fal"], toolSettings: { fal: { models: [model], only_listed: true } },
  } });
  await storeAgentDisk(server, AGENT, { diskId: DISK.diskId });
  assert.deepEqual(await store.settings.get(agentDiskKey(AGENT)), { diskId: DISK.diskId });
  assert.equal(await store.settings.get("archil"), undefined);
  await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-archil-claim-early-0002"));
  await server.runs.create({ id: RUN, agentId: AGENT, revisionId: "rev-1" }, {
    body: { input: { content: "Draw." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } },
    sealed: sealRunLaunch(SEAL_KEY, RUN, { model: { key: "synthetic-run-key-00000001", origin } }),
  });
  const computerDeps = { kinds: KINDS, providers: {}, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log };
  const deps = {
    env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf, computerForClaim, computerDeps, log,
    mountControl: { baseUrl: control.baseUrl, fetch: control.fetch }, makeArchilDisk: () => disk,
  };
  const createLoop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log });
  runner = startRunner({ store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 60_000, stopMarginMs: 5_000, createLoop });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && now;
  }, "the run rests");
  assert.equal(row.state, "ended", lines.slice(-30).join("\n"));
  assert.ok(asked);
  assert.ok(readFileSync(join(dir, "fal-openapi-reads"), "utf8").split("\n").includes(model), "fal's schema came from the fixed answer");
  // An operator-priced job may read fal's price once before admission; the job itself is the submit, its status and its result.
  const priced = calls.filter(([, path]) => path === FAL_PRICING_PATH);
  assert.ok(priced.length <= 1, `fal's price read at most once: ${JSON.stringify(priced)}`);
  assert.deepEqual(calls.filter(([, path]) => path !== FAL_PRICING_PATH), [["POST", "/fal-submit/" + model], ["GET", result + "/status"], ["GET", result]], JSON.stringify(gw.requests.at(-1)?.body?.messages).slice(-560));
});
