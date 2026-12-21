// A runner's shutdown keeps the run's computer for the next claim, as a park does (spec-holds.ts, ParkCause "shutdown"),
// through the runner, the pi spec and the adapter loop as they really run: a desktop run whose model request is in
// flight when runner-a closes is handed back with its desktop kept, nothing on it ended; runner-b's claim takes the
// same desktop back (no create, said to be the same one) and the run ends there, which lets it go.
//
// The desktop is --faux's machine behind a loopback vendor that keeps its computers across claims, as a vendor's account
// does (runner-park-keeps-computer.test.mjs): any runner reaches it, so it is not pinned.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { keptKeyOf, readKept } = await import("../dist/workspace/computer-kept.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const DESKTOP = { kind: "desktop", provider: "faux-desktop" };
const FAUX = fauxComputers();
const SAME = "It's the same desktop, as the wait left it.";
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

/** A vendor of --faux's desktops that keeps them across claims; every create and release recorded, with what ran on the
 *  desktop when it was deleted. */
function fauxVendor() {
  const entry = FAUX.kinds.PROVIDERS.find((one) => one.id === "faux-desktop");
  const computers = new Map();
  const calls = [];
  let made = 0;
  const provider = {
    id: "faux-desktop",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    async list(labels) {
      const held = [...computers.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: held.map((one) => ({ ref: { id: one.id, name: one.id }, labels: { ...one.labels }, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "open" })) };
    },
    async create(spec) {
      const id = `d${++made}`;
      calls.push(["create", id]);
      computers.set(id, { id, labels: { ...spec.labels }, desk: await FAUX.launch(entry, { kind: "desktop", keys: {} }), running: [] });
      return { ok: true, value: { id, name: id } };
    },
    async attach({ id }) {
      if (!computers.has(id)) return { ok: false, error: { code: "not_found", message: `no computer ${id}` } };
      return { ok: true, value: { id, name: id, spec: { image: "faux", user: "1000:1000", network: "open" } } };
    },
    async connect({ id }) {
      const one = computers.get(id);
      if (!one) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client: one.desk.client, hello: one.desk.hello, close: async () => {} } };
    },
    async watch() {
      return { ok: true, value: { input: async () => ({ ok: true, value: { done: 0 } }), close: async () => {} } };
    },
    async release(ref, how) {
      calls.push(["release", ref.id, how, ...(computers.get(ref.id)?.running ?? [])]);
      if (how === "delete") {
        await computers.get(ref.id)?.desk.release().catch(() => {});
        computers.delete(ref.id);
      }
      return { ok: true, value: undefined };
    },
  };
  return { provider, computers, calls };
}

const creates = (vendor) => vendor.calls.filter(([verb]) => verb === "create").map(([, id]) => id);
const releases = (vendor) => vendor.calls.filter(([verb]) => verb === "release");

test("a runner's shutdown mid-turn keeps the run's desktop, nothing on it ended, and the next runner's claim takes it back with what runs on it: no create, said to be the same desktop, let go at the run's end", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-shutdown-keeps-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Desk" }, { id: "rev-1", kind: "agentic", body: { instructions: "Look.", computer: DESKTOP, tools: ["read"] } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Look." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } } });
  await server.flush?.();
  // runner-a's request is in flight until its shutdown cuts it; runner-b's resume answers.
  const requests = [];
  const answer = scriptedOrigin([{ say: "done" }], requests);
  let inFlight;
  const fetch = (url, init) => {
    if (runners.length > 1) return answer(url, init);
    inFlight = true;
    return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")), { once: true }));
  };
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch, price: () => 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 100 };
  const vendor = fauxVendor();
  const computerDeps = { kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => vendor.provider }, spec: () => ({ image: "faux", lifetimeMs: 600_000, network: "open" }), check: { readBackOf } };
  const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
  const runner = (name) => {
    const one = startRunner({
      store, name, ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000, drainMs: 0,
      createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (harness, given) => (harness === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : undefined) }),
    });
    runners.push(one);
    return one;
  };

  const a = runner("runner-a");
  await until(() => inFlight && creates(vendor).length === 1, "runner-a's turn in flight on its desktop");
  // What the run started on the desktop before the shutdown (a dev server), as the vendor's machine holds it.
  vendor.computers.get("d1").running.push("dev-server");
  await a.close();
  const handed = await server.runs.get(RUN);
  assert.deepEqual([handed.state, handed.runner], ["running", null], "handed back still running");
  assert.deepEqual(releases(vendor), [], "the desktop neither deleted nor paused at the shutdown");
  const kept = await readKept(server.settings, RUN);
  assert.deepEqual([kept?.id, kept?.runner], ["d1", undefined], "kept for any runner's claim");

  runner("runner-b");
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  }, "the run ends on runner-b");
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.deepEqual(creates(vendor), ["d1"], "the same desktop: no create at the resume");
  await until(() => releases(vendor).length > 0, "let go at the run's end", 10_000);
  assert.deepEqual(releases(vendor), [["release", "d1", "delete", "dev-server"]], "deleted once, at the run's end, what ran on it before the shutdown still running then");
  const said = (await runTimeline(server, RUN, ctx)).map((entry) => entry.summary ?? "");
  assert.equal(said.filter((summary) => summary.endsWith(SAME)).length, 1, `the resume said it is the same one: ${JSON.stringify(said)}`);
  assert.equal(await server.settings.get(keptKeyOf(RUN)), undefined, "the keep taken");
});
