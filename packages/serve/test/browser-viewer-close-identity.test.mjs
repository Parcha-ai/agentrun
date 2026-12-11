import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import * as faux from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createBrowserExtension } from "@parcha/pi-browser/durable";
import { createLiveView, liveViewProvider } from "@parcha/pi-browser/live-view";
import { FakeBackend, fakeDriver, fixturePage } from "@parcha/pi-browser/testing";
import { dropLiveViewer, liveViewerLink, putLiveViewer, sessionHandovers, viewerPublications } from "../dist/browser-live.js";
import { heldFor } from "../dist/runner/run-child-host.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { queued, storeOn } from "./store-helpers.mjs";

const KEY = randomBytes(32);
const START = "https://example.test/start";

async function viewerRun(t, { fail = null, onStatus, beforePut, afterPut } = {}) {
  const { store } = await storeOn(t);
  await queued(store, "run-1");
  const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
  const backend = new FakeBackend({ start: START, pages: { [START]: fixturePage(START, "Start.") } });
  const view = createLiveView({ hostOrigin: null, viewer: { html: "", js: "", css: "" } });
  const calls = [];
  const changes = [];
  const browserProvider = liveViewProvider({
    ...backend.provider,
    async create(spec, signal) {
      calls.push("create");
      if (fail === 401 || fail === 403) {
        const status = fail;
        fail = null;
        throw Object.assign(new Error("refused"), { status });
      }
      return backend.provider.create(spec, signal);
    },
    async status(ref, signal) {
      calls.push("status");
      return onStatus ? onStatus(ref, signal) : backend.provider.status(ref, signal);
    },
    async release(ref, signal) {
      calls.push(["release", view.known(ref.tag)]);
      await backend.provider.release(ref, signal);
    },
  }, view);
  const handovers = sessionHandovers({
    put: async (handover) => {
      await beforePut?.();
      const written = await putLiveViewer(store, KEY, claim, handover);
      if (written) await afterPut?.();
      return written;
    },
    drop: (receipt) => dropLiveViewer(store, claim, receipt),
  });
  let check = false;
  const browser = createBrowserExtension({
    provider: () => browserProvider,
    driver: fakeDriver(backend),
    evidence: { file: async () => null },
    beforeCreate: async () => {
      if (fail === "barrier") {
        fail = null;
        throw new Error("barrier refused");
      }
    },
    onSession: async (row, change) => {
      changes.push({ change, tag: row.session.tag, resourceId: row.session.resourceId, liveView: row.liveView, reason: row.session.releaseReason });
      await handovers.changed(row, change);
    },
    tools: { browser_read: async (_args, port) => {
      const ended = check ? await port.ended() : false;
      if (!check) await port.session();
      return { content: [{ type: "text", text: ended ? "ended" : "read" }] };
    } },
  });
  const model = faux.fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(model.provider);
  const registry = createRegistry();
  registry.install(browser.extension);
  const harness = await Harness.open(store.journal(claim), { models, registry, onReport: () => {} }, ctx);
  t.after(async () => {
    await harness.close(ctx);
    await browser.close();
    await view.close();
  });
  const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } }, init: async (tx, id) => {
    Object.assign(await tx.doc(browser.docs.Config, id), {
      label: "run", run: "run-1", policy: { proxies: false, verified: false, captcha: false, geolocation: null, region: null, contextId: null, sessionTimeoutS: 1800, idleReleaseS: 0, batchTimeoutMs: 60_000 },
    });
  } });
  await browser.reconcile(harness, () => true, ctx);
  const turn = async (ended = false) => {
    check = ended;
    model.setResponses([
      faux.fauxAssistantMessage([faux.fauxToolCall("browser_read", {})], { stopReason: "toolUse" }),
      faux.fauxAssistantMessage([faux.fauxText("done")], { stopReason: "stop" }),
    ]);
    await (await root.submit({ type: "input", content: "check" }, ctx)).wait(ctx);
  };
  const release = async () => {
    await browser.release(root, "close", ctx);
    await browser.drain(harness, ctx);
  };
  const link = () => liveViewerLink(store, KEY, claim.runId, async () => true);
  const reopen = async (tag, fullscreen, resourceId = tag) => {
    await handovers.reopened(tag, resourceId, fullscreen);
    return link();
  };
  return { backend, browserProvider, calls, changes, claim, handovers, link, release, reopen, store, turn, view };
}

for (const fail of ["barrier", 401, 403]) {
  test(`create failure ${fail} emits without a view and permits the next launch`, { timeout: 30_000 }, async (t) => {
    const run = await viewerRun(t, { fail });
    const unrelated = await run.view.open("unrelated", "ws://127.0.0.1:9/devtools/browser/test");
    const standing = await run.reopen("unrelated", unrelated.fullscreen);
    assert.ok(standing);
    await run.turn();
    assert.deepEqual(run.changes.map(({ change, resourceId, liveView, reason }) => [change, resourceId, liveView, reason]), [["released", null, null, "create_failed"]]);
    assert.deepEqual(run.calls, fail === "barrier" ? [] : ["create"]);
    assert.equal(run.view.tracked().sessions, 1, "the unrelated viewer remains the only open view");
    assert.deepEqual(await run.link(), standing, "the failed create leaves the unrelated handover readable");
    await run.turn();
    assert.equal(run.changes.at(-1).change, "launched");
    assert.ok(run.changes.at(-1).liveView, "the next launch can hand over a view");
  });
}

test("explicit release closes the local viewer before calling the provider and notifying the host", { timeout: 30_000 }, async (t) => {
  const run = await viewerRun(t);
  await run.turn();
  const [opened] = run.changes;
  assert.ok(run.view.known(opened.tag));
  assert.ok(await run.link());
  await run.release();
  assert.deepEqual(run.calls.filter(Array.isArray), [["release", null]]);
  assert.deepEqual(run.changes.map(({ change, tag, resourceId }) => [change, tag, resourceId]), [["launched", opened.tag, opened.resourceId], ["released", opened.tag, opened.resourceId]]);
  assert.equal(run.changes.at(-1).liveView, null);
  assert.equal(await run.link(), undefined);
});

test("status loss reports the durable resource and leaves the local viewer open", { timeout: 30_000 }, async (t) => {
  const run = await viewerRun(t, { onStatus: () => Promise.resolve("gone") });
  await run.turn();
  const [opened] = run.changes;
  await run.turn(true);
  assert.deepEqual(run.calls, ["create", "status"]);
  assert.deepEqual(run.changes.at(-1), { change: "released", tag: opened.tag, resourceId: opened.resourceId, liveView: null, reason: "ended" });
  assert.deepEqual(run.view.known(opened.tag), opened.liveView);
  assert.equal(await run.link(), undefined);
});

async function replaceView(run, { tag, resourceId }) {
  const ref = { id: resourceId, tag };
  const first = await run.link();
  assert.ok(first);
  await run.browserProvider.release(ref);
  const reopened = await run.browserProvider.liveView(ref);
  assert.ok(reopened);
  const replacement = await run.reopen(tag, reopened.fullscreen, resourceId);
  assert.ok(replacement);
  assert.notDeepEqual(replacement, first);
  return replacement;
}

test("terminal status read after replacement closes the replacement", { timeout: 30_000 }, async (t) => {
  const run = await viewerRun(t, { onStatus: () => Promise.resolve("gone") });
  await run.turn();
  const [opened] = run.changes;
  await replaceView(run, opened);
  await run.turn(true);
  assert.deepEqual(run.changes.at(-1), { change: "released", tag: opened.tag, resourceId: opened.resourceId, liveView: null, reason: "ended" });
  assert.ok(run.view.known(opened.tag));
  assert.equal(await run.link(), undefined, "the replacement was the viewer when this status check started");
});

for (const newResource of [false, true]) {
  const name = newResource
    ? "a delayed terminal status leaves a same-tag viewer for a different resource readable"
    : "a delayed terminal status drops the replacement viewer on the same resource";
  test(name, { timeout: 30_000 }, async (t) => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const run = await viewerRun(t, {
      onStatus: async (ref, signal) => {
        entered.resolve(ref);
        await finish.promise;
        return run.backend.provider.status(ref, signal);
      },
    });
    await run.turn();
    const [opened] = run.changes;
    const first = await run.link();
    assert.ok(first);
    const ending = run.turn(true);
    let replacement;
    try {
      const original = await Promise.race([entered.promise, ending.then(() => assert.fail("the status check was never called"))]);
      assert.deepEqual(original, { id: opened.resourceId, tag: opened.tag });
      await run.view.release(original.tag);
      const next = newResource ? await run.browserProvider.create({ tag: original.tag }) : original;
      assert.equal(next.tag, original.tag);
      assert.equal(next.id === original.id, !newResource);
      const reopened = await run.browserProvider.liveView(next);
      assert.ok(reopened);
      replacement = await run.reopen(next.tag, reopened.fullscreen, next.id);
      assert.ok(replacement);
      assert.notDeepEqual(replacement, first);
      await run.backend.provider.release(original);
      assert.equal(await run.backend.provider.status(next), newResource ? "running" : "stopped");
    } finally {
      finish.resolve();
      await ending;
    }
    assert.deepEqual(run.changes.at(-1), { change: "released", tag: opened.tag, resourceId: opened.resourceId, liveView: null, reason: "ended" });
    assert.deepEqual(await run.link(), newResource ? replacement : undefined, name);
  });
}

test("a child publication must match the bound session's resource", { timeout: 30_000 }, async (t) => {
  const run = await viewerRun(t);
  await run.turn();
  const [{ tag, resourceId }] = run.changes;
  const child = () => heldFor({ store: run.store, sealKey: KEY, env: {} }, {
    claim: run.claim, run: { agentId: "agent-1" }, launch: { input: { content: "test" } },
    revision: { kind: "agentic", body: {} }, claimed: {}, viewer: { port: 45123 },
  }, heldRedactor((text) => text), () => {});
  const receipt = { tag, id: randomBytes(16).toString("base64url") };
  const offered = { ...receipt, token: randomBytes(32).toString("base64url"), port: 9 };
  const owner = child().held;
  const first = await run.link();
  assert.equal(await owner.liveViewerPut({ ...offered, resourceId: "other-resource" }), false, "a mismatched resource is refused");
  assert.deepEqual(await run.link(), first);
  assert.equal(await owner.liveViewerPut({ ...offered, resourceId }), true);
  await child().held.liveViewerDrop(receipt);
  await owner.liveViewerDrop(tag);
  assert.match((await run.link()).viewer, new RegExp(receipt.id));
  const newer = { ...offered, id: randomBytes(16).toString("base64url"), resourceId };
  assert.equal(await owner.liveViewerPut(newer), true);
  await owner.liveViewerDrop(receipt);
  assert.match((await run.link())?.viewer ?? "", new RegExp(newer.id), "an exact drop cannot resolve the latest viewer by tag");
  await owner.liveViewerDrop({ tag, id: newer.id });
  assert.equal(await run.link(), undefined);
  assert.equal(await owner.liveViewerPut(offered), false, "a put missing its resource ID is refused");
  assert.equal(await owner.liveViewerPut({ ...offered, resourceId: null }), false, "a null resource ID is refused");
  assert.equal(await run.link(), undefined, "a refused put stores no viewer");
});

test("teardown keeps a same-tag handover owned by another publisher", { timeout: 30_000 }, async (t) => {
  const run = await viewerRun(t);
  await run.turn();
  const [{ tag }] = run.changes;
  const id = randomBytes(16).toString("base64url");
  const token = randomBytes(32).toString("base64url");
  const otherBinding = sessionHandovers({
    put: (handover) => putLiveViewer(run.store, KEY, run.claim, handover),
    drop: (receipt) => dropLiveViewer(run.store, run.claim, receipt),
  });
  try {
    await otherBinding.reopened(tag, "another-resource", `http://127.0.0.1:45123/v/${id}#t=${token}`);
    const replacement = await run.link();
    assert.match(replacement?.viewer ?? "", new RegExp(id));
    await run.handovers.released();
    assert.deepEqual(await run.link(), replacement, "only the releasing binding's viewers are eligible");
  } finally {
    await otherBinding.released();
  }
});

test("teardown drains a pending handover before removing its exact viewer", { timeout: 30_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const run = await viewerRun(t, { beforePut: () => { entered.resolve(); return finish.promise; } });
  const launched = run.turn();
  let tornDown;
  try {
    await Promise.race([entered.promise, launched.then(() => assert.fail("the handover never reached put"))]);
    tornDown = run.handovers.released();
  } finally {
    finish.resolve();
    await launched;
  }
  await tornDown;
  assert.equal(await run.link(), undefined, "the pending put cannot outlive teardown");
});

for (const close of ["terminal status", "binding release"]) {
  test(`${close} removes a viewer whose put committed without an acknowledgement`, { timeout: 30_000 }, async (t) => {
    const run = await viewerRun(t, {
      onStatus: () => Promise.resolve("gone"),
      afterPut: () => { throw new Error("acknowledgement lost"); },
    });
    await run.turn();
    const [{ tag }] = run.changes;
    assert.ok(await run.link(), "the Store put committed before its acknowledgement was lost");
    if (close === "terminal status") {
      await run.turn(true);
      assert.deepEqual(run.changes.map(({ change }) => change), ["launched", "released"]);
      assert.equal(run.changes.at(-1).tag, tag);
    } else {
      await run.handovers.released();
    }
    assert.equal(await run.link(), undefined, "the exact receipt still authorizes cleanup after an uncertain put");
  });
}

test("an uncertain viewer put can retry the same receipt", { timeout: 30_000 }, async (t) => {
  let lose = true;
  const run = await viewerRun(t, { afterPut: () => {
    if (lose) {
      lose = false;
      throw new Error("acknowledgement lost");
    }
  } });
  await run.turn();
  const [opened] = run.changes;
  const first = await run.link();
  assert.ok(first);
  assert.deepEqual(await run.reopen(opened.tag, opened.liveView.fullscreen, opened.resourceId), first);
  await run.handovers.released();
  assert.equal(await run.link(), undefined);
});

test("a put refused by the Store leaves no close receipt", async () => {
  const publications = viewerPublications({
    put: async () => false,
    drop: async () => assert.fail("a refused put gives no close receipt"),
  });
  assert.equal(await publications.put({ tag: "browser", id: "viewer", resourceId: "resource", port: 45123, token: "test" }), false);
  await publications.ended("browser", "resource");
  await publications.released();
});
