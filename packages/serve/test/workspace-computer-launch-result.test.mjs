import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { accountOf, imageKey } from "../dist/image-builds.js";
import { bookedIn } from "../dist/paid-calls.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { traceClaim } from "./workspace-computer-trace.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const request = "0123456789ab:1764547200000:run#3";
const sandbox = { provider: "Modal", kind: "sandbox" };
const hello = { os: "linux", arch: "amd64" };
const replaced = { kind: "sandbox", folder: "bind" };
const tail = ["release", "syncProject", "keepRow", "leave", "park"];
const start = [["starting", sandbox], ["list"], ["create", request], ["connect", "c1"]];
const spec = (network) => () => ({ image: "prepared", lifetimeMs: 60_000, network });
const tool = (step) => bookedIn({ call: "tool", pause: async () => {} }, step);

for (const [name, network, reach] of [
  ["open", "open", undefined],
  ["offline", "none", "none"],
  ["limited", { allow: ["one.test", "two.test"] }, { allow: ["one.test", "two.test"] }],
]) {
  const reachKey = reach ? ["reach"] : [];
  for (const previous of [false, true]) {
    test(`an eager ${name} sandbox with a previous computer: ${previous}`, async (t) => {
      const { claim, events } = traceClaim(t);
      const result = await claim(3, { startNow: true, spec: spec(network), hadComputer: async () => previous });
      assert.deepEqual(Object.keys(result), [
        "computer", ...(previous ? ["replaced"] : []), "fresh", ...reachKey, "keeps", "size", "port", ...tail,
      ]);
      assert.deepEqual(result.reach, reach);
      assert.deepEqual(result.replaced, previous ? replaced : undefined);
      const info = { ...sandbox, hello, ...(previous ? { replaced } : {}) };
      assert.deepEqual(events, [...start, ["ready", info], ["made", "sandbox"]]);
      assert.equal(events.at(-2)[1].replaced, result.replaced);
      await result.release();
    });
  }

  for (const source of ["left", "kept"]) {
    test(`a ${source} sandbox takes its ${name} reach from the new claim`, async (t) => {
      const { claim, events } = traceClaim(t);
      const first = await claim(3, { startNow: true });
      assert.equal(await (source === "left" ? first.leave() : first.park("answer")), true);
      events.length = 0;
      const result = await claim(4, { spec: spec(network), hadComputer: async () => true });
      assert.deepEqual(Object.keys(result), ["computer", ...reachKey, "keeps", "size", "port", ...tail]);
      assert.deepEqual(result.reach, reach);
      const info = { ...sandbox, hello, ...(source === "kept" ? { kept: true } : {}) };
      assert.deepEqual(events, [
        ["attach", "c1"], ["connect", "c1"], ["inherit"], ["ready", info], ["made", "sandbox"],
      ]);
      await result.release();
    });
  }

  test(`a persistent desktop keeps its ${name} reach without becoming fresh`, async (t) => {
    const { claim, events, intervals } = traceClaim(t, { kind: "desktop", provider: "orgo", persistent: true });
    const result = await claim(3, { spec: spec(network), hadComputer: async () => true });
    assert.deepEqual(Object.keys(result), ["computer", "hold", "held", "outlives", ...reachKey, ...tail]);
    assert.deepEqual(result.reach, reach);
    assert.equal(result.outlives, true);
    await result.release();
    assert.deepEqual(events.slice(-3), [["close", "c1"], ["detach", "c1"], ["revoke"]]);
    assert.deepEqual(await intervals(), []);
  });
}

test("a lazy port follows the computer without publishing the launch twice", async (t) => {
  const { claim, events, intervals } = traceClaim(t);
  const result = await claim(3, { spec: spec("none"), hadComputer: async () => true });
  const { port } = result;
  const keys = ["computer", "replaced", "fresh", "reach", "keeps", "size", "port", ...tail];
  const mounted = { ...replaced, folder: "archil" };
  assert.deepEqual(Object.keys(result), keys);
  assert.deepEqual(result.replaced, mounted);
  assert.equal(result.reach, "none");
  assert.equal((await port(8000)).error.code, "unsupported");
  assert.deepEqual(events, [["list"]]);
  assert.deepEqual(await intervals(), []);
  await tool(() => result.computer.lazy.make());
  assert.equal((await port(8000)).error.code, "denied");
  assert.deepEqual(Object.keys(result), keys);
  assert.deepEqual(events, [
    ["list"], ["starting", sandbox], ["create", request], ["connect", "c1"],
    ["ready", { ...sandbox, hello, replaced: mounted }], ["made", "sandbox"],
  ]);
  assert.equal(events.at(-2)[1].replaced, result.replaced);
  await result.release();
});

test("a browser defers its sessions and exposes no machine or network flags", async (t) => {
  const { claim, events, intervals } = traceClaim(t, { kind: "browser", provider: "local-chrome" });
  const result = await claim(3, { spec: spec("none"), hadComputer: async () => true });
  assert.deepEqual(Object.keys(result), ["computer", ...tail]);
  assert.equal(result.computer.kind, "browser");
  assert.deepEqual(events, [["list"]]);
  await result.release();
  assert.deepEqual(await intervals(), []);
});

// A left computer can be published inside reattach before a callback
// throws. The fallback is lazy, but onMade already has a kind to report.
test("a lazy fallback remembers a left sandbox after its ready callback throws", async (t) => {
  const { claim, events, mark } = traceClaim(t);
  const first = await claim(3, { startNow: true });
  await first.leave();
  events.length = 0;
  const result = await claim(4, {
    spec: spec("none"),
    onConnected() { mark("ready failed"); throw new Error("callback failed"); },
  });
  assert.equal(result.fresh, true);
  assert.equal(result.reach, "none");
  assert.equal(await result.computer.lazy.made(), false);
  assert.deepEqual(events, [
    ["attach", "c1"], ["connect", "c1"], ["inherit"], ["ready failed"],
    ["delete", "c1"], ["revoke"], ["list"], ["made", "sandbox"],
  ]);
  await result.release();
});

test("an eager sandbox uses the rebuilt image and claim labels again after loss", async (t) => {
  const startedAt = 1_764_547_200_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: startedAt });
  const root = mkdtempSync(join(tmpdir(), "launch-image-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const image = { from: "python:3.12-slim", build: ["echo ready"] };
  const account = accountOf("daytona", { DAYTONA_API_KEY: "fixture" });
  const rows = new Map([[imageKey("daytona", image), { id: "old", account }]]);
  const settings = {
    get: async (key) => rows.get(key),
    put: async (key, value) => void rows.set(key, value),
    async putIfAbsent(key, value) {
      if (!rows.has(key)) rows.set(key, value);
      return rows.get(key);
    },
    async replaceIf(key, was, value) {
      if (JSON.stringify(rows.get(key)) !== JSON.stringify(was)) return false;
      rows.set(key, value);
      return true;
    },
    removeIf: async (key, was) => JSON.stringify(rows.get(key)) === JSON.stringify(was) && rows.delete(key),
    remove: async (key) => void rows.delete(key),
    all: async ({ prefix }) => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
  };
  const ok = (value) => ({ ok: true, value });
  const calls = [];
  let made = 0;
  const provider = {
    id: "daytona", version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [], list: async () => ok([]),
    hasImage: async (id) => ok(id !== "old"),
    buildImage: async () => { calls.push("rebuild"); return ok("new"); },
    async create({ image, labels }, { requestId }) {
      calls.push([image, labels, requestId]);
      if (image === "old") return { ok: false, error: { code: "invalid", message: "image missing" } };
      const id = "c" + ++made;
      return ok({ id, name: id });
    },
    async connect({ id }) {
      const client = {
        call: async () => id === "c1"
          ? { ok: false, error: { code: "gone", goneReason: "provider_deleted", message: "deleted" } }
          : ok({ type: "dir" }),
        close() {},
      };
      return ok({ hello: { ...hello, kind: "linux", groups: ["exec", "files", "processes"] }, client, close: async () => {} });
    },
    release: async () => ok(),
  };
  const result = await computerForClaim({
    runId: "run", server: "0123456789ab", startedAt, epoch: 3, computer: { kind: "sandbox", provider: "daytona", image },
  }, { settings }, {
    mode: 2, kinds: KINDS, keyOf: async (key) => key === "DAYTONA_API_KEY" ? "fixture" : undefined, providers: { daytona: () => provider },
    workspace: localWorkspace(root), check: { readBackOf }, spec: spec("none"), noFolder: true,
    startNow: true, recreates: 1, log() {},
  });
  const stat = () => tool(() => result.computer.computer.client.call("files.stat", { path: "/workspace" }));
  assert.equal((await stat()).error.code, "gone");
  assert.equal((await stat()).ok, true);
  const labels = { "agentrun.run": "run", "agentrun.epoch": "3", "agentrun.run.server": "0123456789ab", "agentrun.run.start": String(startedAt) };
  assert.deepEqual(calls, [
    ["old", labels, request], "rebuild", ["new", labels, request + "#retry-1"], ["new", labels, request + "#lost-1"],
  ]);
  await result.release();
});

test("an injected fallback retains the kind and reach already reported for the left computer", async (t) => {
  const { claim, events, mark } = traceClaim(t, { kind: "desktop", provider: "e2b" });
  await (await claim(3)).leave();
  events.length = 0;
  let inject = false;
  const result = await claim(4, {
    spec: spec("none"),
    launches: () => inject,
    onConnected() { inject = true; throw new Error("callback failed"); },
    async launch() {
      mark("injected");
      const groups = ["screen", "input.pointer", "input.keys"];
      return { id: "box", groups, hello: { ...hello, kind: "linux", groups }, client: { call() {}, close() {} }, release: async () => {} };
    },
  });
  assert.equal(result.fresh, true);
  assert.equal(result.reach, "none");
  assert.deepEqual(events.slice(-2), [["injected"], ["made", "desktop"]]);
  await result.release();
});
