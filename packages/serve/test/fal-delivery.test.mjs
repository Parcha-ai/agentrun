// The hosted tool, the adapter loop and the run's own journal. Only the model and the provider are fixtures.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openSqliteStore } from "../dist/store/index.js";
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { FalDelivery } from "../dist/runner/fal-delivery.js";
import { heldIn } from "../dist/computer-held.js";
import { entriesOf } from "../dist/computer-commands.js";
import { liveKey } from "../dist/store/live-place-keys.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { startRunner } from "../dist/runner/runner.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_ANSWER_MAX_BYTES, FAL_PRICING_PATH, falTool } from "../dist/fal-gateway.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { SAMPLES } from "./fixtures/media-samples.mjs";

// fal's OpenAPI is never read here: an operator-priced job's quote before admission finds no default size for an input
// that names none, so the job is held at the operator's price and nothing leaves the test.
mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));

after(closeOpenSessions);
const model = "fal-ai/video/example";
const request_id = "00000000-0000-4000-8000-000000000001";
const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };

async function job(t, ready, mode = "ok", child) {
  const dir = child?.dir ?? mkdtempSync(join(tmpdir(), "fal-delivery-"));
  const park = mode === "cancel" || mode === "steer";
  // A replacement process sees the crashed runner's lease as expired.
  const slow = new AbortController();
  if (mode === "slow") {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", ms => ms === 30_000 ? slow.signal : timeout(ms));
  }
  const db = child
    ? { runners: [await openSqliteStore({ file: child.file, role: "runner", now: () => Date.now() + (child.resume ? 120_000 : 0) })] }
    : await stores({ runners: mode === "loss" ? 2 : 1, time: () => park ? 600_000 : Date.now() });
  if (!child) await queue(db.server, "run-1");
  const requests = [], calls = [], epochs = [];
  // What each claim's release was told: the park's cause where the claim kept its computer, else null.
  const releases = [];
  const live = new Set();
  // "pending-unpriced": fal states no price for the model and the gateway's submit no cost, so the job is unpriced.
  const unpriced = mode === "pending-unpriced";
  const prices = { prices: new Map(unpriced ? [] : [[model, 0.35]]) };
  // Only the tool and its wake clock advance. The store sees those wakes as already due.
  let now = 0, downloads = 0, explicit, resultReads = 0;
  const trace = (line) => { if (child) appendFileSync(join(dir, "trace"), line + "\n"); };
  const inFlight = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const script = [{ call: "fal" }, { say: "done" }];
  const spec = piAdapterSpec({ script, tools: { fal: { name: "fal", run() { assert.fail(); } } }, hooks }, { requests });
  const createLoop = createAdapterLoop(async (claim, run) => {
    epochs.push(claim.epoch);
    live.add(claim.epoch);
    const later = epochs.length > 1 || !!child?.resume;
    if (later && child?.cut === "park") process.exit(70);
    if (later) {
      const wake = mode === "twice" && epochs.length === 2 ? 1847 : ready;
      now = Math.max(now, wake * 1000);
      assert.ok(epochs.length < 5, "polling must finish");
    }
    const base = await spec(claim, run);
    const work = localWorkspace(dir);
    const save = work.writeNew.bind(work);
    work.writeNew = async (...args) => {
      const saved = await save(...args);
      if (saved) trace("save");
      if (child?.cut === "save") process.exit(72);
      return saved;
    };
    const deps = {
      runId: claim.runId, base: "https://gateway.invalid", key: () => later && mode === "deleted" ? undefined : later && mode === "changed" ? "different" : "fixture",
      models: [model], prices, work, workspace: later && mode === "moved" ? "other" : "original", now: () => now,
      wait: async () => { now = Math.min(ready * 1000, 600_000); },
      fetch: async (url, { method, signal }) => {
        signal.throwIfAborted();
        // fal's pricing route answers no price, so the job is held at the operator price; the rows count job reads only.
        if (new URL(url).pathname === FAL_PRICING_PATH) return new Response(null, { status: 404 });
        trace(method);
        calls.push({ epoch: claim.epoch, method, url });
        if (method === "POST") return Response.json({ request_id }, { headers: unpriced ? {} : { "x-litellm-response-cost": "0.35" } });
        assert.equal(method, "GET");
        if (later && mode === "loss" && claim.runner === "runner-a") {
          inFlight.resolve();
          await resume.promise;
          signal.throwIfAborted();
        }
        if (later && mode === "cancelled") return Response.json({ status: "CANCELLED" });
        if (later && mode === "race" && !explicit) {
          explicit = tool.execute({ model, request_id }, { callId: "explicit" }, { abortSignal: signal });
        }
        if (mode === "transient" && !later && now > 600_000) return new Response(null, { status: 503 });
        if (later && mode === "missing") return new Response(null, { status: 404 });
        if (later && mode === "cancel-between" && url.endsWith("/status")) {
          await db.server.command("run-1", { kind: "cancel" });
        }
        if (later && mode === "cancel-poll") {
          await db.server.command("run-1", { kind: "cancel" });
          // The runner may act on the cancel before the write above returns, and a past abort fires no event.
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
          signal.throwIfAborted();
        }
        if (url.endsWith("/status")) return Response.json({ status: now >= ready * 1000 ? "COMPLETED" : "IN_PROGRESS" });
        if (later && mode === "cancel-result") await db.server.command("run-1", { kind: "cancel" });
        // The gateway's first result read after a reclaim answers that the result is not ready yet, though its status said
        // COMPLETED: a 202 IN_PROGRESS, an empty 202, a 202 past the answer limit (read or declared), or a 200 IN_QUEUE envelope.
        if (later && (mode.startsWith("result-pending") || unpriced) && resultReads++ === 0) {
          if (mode === "result-pending-empty") return new Response(null, { status: 202 });
          if (mode === "result-pending-queue") return Response.json({ status: "IN_QUEUE", queue_position: 0 });
          if (mode === "result-pending-over") return new Response("x".repeat(FAL_ANSWER_MAX_BYTES + 1), { status: 202 });
          if (mode === "result-pending-declared") return new Response("{}", { status: 202, headers: { "content-length": String(FAL_ANSWER_MAX_BYTES + 1) } });
          return Response.json({ status: "IN_PROGRESS" }, { status: 202 });
        }
        if (mode === "failed") return Response.json({ detail: "Failed" }, { status: 422 });
        const kind = mode === "unsupported" ? "image/svg+xml" : "video/mp4";
        return Response.json({ file: { content_type: kind, url: mode === "unsupported" ? "https://v3.fal.media/files/out.svg" : "https://v3.fal.media/files/out.mp4" } });
      },
      guard: {
        lookup: async () => ["93.184.216.34"],
        fetchImpl: async () => {
          if (child?.cut === "get") process.exit(71);
          if (mode === "slow") {
            now += 45_000;
            slow.abort();
          }
          downloads++;
          if (later && mode === "cancel-save") await db.server.command("run-1", { kind: "cancel" });
          return new Response(SAMPLES.mp4.bytes, { headers: { "content-type": "video/mp4" } });
        },
      },
    };
    const tool = falTool(() => deps, [model], "gateway", prices, undefined, false, false, run.falDelivery);
    const call = async (_, context) => {
      const result = await tool.execute({ model, input: { prompt: "A cloud" } }, { callId: context.callId }, { abortSignal: context.signal });
      if (mode === "owner") now = ready * 1000;
      if (mode === "transient") {
        now = ready * 1000;
        await tool.execute({ model, request_id }, { callId: "collect" }, { abortSignal: context.signal });
      }
      if (mode === "replay") {
        now = ready * 1000;
        for (const callId of ["collect", "replay"]) {
          await tool.execute({ model, request_id }, { callId }, { abortSignal: context.signal });
        }
      }
      return { text: JSON.stringify(result.details) };
    };
    return {
      ...base,
      modelKey: { fresh: async () => {}, everHeld: () => true },
      release: async (how) => { live.delete(claim.epoch); releases.push(how?.parked ?? null); },
      ...(mode === "owner" ? { held: { minutes: 30 } } : {}),
      ...(mode === "held" ? { keptWords: () => "Kept computer" } : {}),
      // A sandbox made at the run's first call of it, not made yet: its words say a keep, but its row is never written
      // (computer-for-claim.ts keepRow answers false before it is made).
      ...(mode === "lazy" ? { keptWords: () => "Kept computer", keep: async () => false } : {}),
      session: { ...base.session, tools: [{ ...base.session.tools[0], call }] },
    };
  }, { now: () => now });
  // Simulate a lost command notification. The result read and save must check for a cancel
  // in the store even if the runner's next periodic command poll is still a minute away.
  const missedWake = ["cancel-between", "cancel-result", "cancel-save"].includes(mode);
  if (missedWake) db.runners[0].watchCommands = () => () => {};
  // A place shared with the run (live-place.ts): it goes on through a park the run goes on from by itself.
  if (park) await db.server.settings.put(liveKey("run-1"), { by: "ada" });
  const start = (store, name) => startRunner({ store, createLoop, name, ...STEADY_LEASE, pollMs: 10, commandPollMs: missedWake ? 60_000 : 20 });
  const runner = start(db.runners[0], "runner-a");
  let successor;
  if (child) {
    await until(async () => {
      const row = await db.runners[0].runs.get("run-1");
      assert.notEqual(row.state, "failed", row.summary);
      return row.state === "ended";
    }, "child end", 30_000);
    await runner.close();
    return;
  }
  t.after(async () => {
    resume.resolve();
    await runner.close();
    await successor?.close();
    await release(db);
    rmSync(dir, { recursive: true, force: true });
  });
  if (mode === "owner") {
    const state = async () => heldIn(await entriesOf(db.server, "run-1", { context: BACKGROUND_CONTEXT, pollMs: 10, takeMs: 1000 }))?.state;
    await until(async () => (await state()) === "waiting", "owner can start", 5000);
    await db.server.command("run-1", { kind: "computer_start" });
    await until(async () => (await state()) === "ended", "owner still holds computer", 5000);
    try {
      await until(async () => {
        const timeline = await runTimeline(db.server, "run-1", BACKGROUND_CONTEXT);
        return /saved.*\.mp4/i.test(JSON.stringify(timeline));
      }, "file saved before hand-back", 5000);
    } finally {
      await db.server.command("run-1", { kind: "computer_release" });
    }
  }
  if (mode === "loss") {
    await until(() => calls.some(c => c.epoch !== epochs[0]), "claim in poll", 15_000);
    await inFlight.promise;
    db.clock.skewMs += STEADY_LEASE.leaseMs + 1_000;
    successor = start(db.runners[1], "runner-b");
    await until(() => epochs.length >= 3, "successor claimed", 15_000);
    resume.resolve();
  }
  if (park) {
    const parked = await until(async () => {
      const row = await db.server.runs.get("run-1");
      return row.runner === null && row.state !== "queued" && row;
    }, "unclaimed park", 10_000);
    assert.equal(parked.state, "parked");
    assert.equal(live.size, 0, "a parked run has released the session and its open key");
    assert.match(parked.summary, /collecting/i);
    assert.equal(parked.wakeAt, 610_000);
    assert.ok(await db.server.settings.get(liveKey("run-1")), "still shared");
    assert.equal(parked.endedAt, null);
    await db.server.command("run-1", mode === "cancel" ? { kind: "cancel" } : { kind: "steer", body: { text: "Continue." } });
  }
  const end = await until(async () => {
    const row = await db.server.runs.get("run-1");
    return (row.state === "ended" || row.state === "failed" || row.state === "stopped") && row.runner === null && row;
  }, "settled run", 30_000);
  assert.equal(end.state, ["cancel", "cancel-poll", "cancel-between", "cancel-result", "cancel-save"].includes(mode) ? "stopped" : "ended", end.summary);
  assert.equal(calls.filter(({ method }) => method === "POST").length, 1);
  assert.equal(requests.length, mode === "steer" ? 3 : 2, "no extra model turn to collect");
  if (mode === "race") {
    assert.ok(explicit);
    await explicit;
  }
  const usage = await runUsageOverStore(db.server, "run-1");
  const charges = usage.lines.filter(l => l.meter === "tools");
  assert.equal(charges.length, 1);
  assert.deepEqual([charges[0].charged_by, charges[0].on_model_key, charges[0].quantity, charges[0].usd], ["fal", true, 1, unpriced ? 0 : 0.35]);
  const timeline = JSON.stringify(await runTimeline(db.server, "run-1", BACKGROUND_CONTEXT));
  return { calls, epochs, downloads, releases, files: readdirSync(dir, { recursive: true }).filter(f => f.endsWith(".mp4")), usage, timeline };
}

if (process.env.FAL_TEST_CUT) {
  await job(null, 601, "ok", JSON.parse(process.env.FAL_TEST_CUT));
  await closeOpenSessions();
} else {
  test("a slow video is collected by a fresh claim with the original charge", async (t) => {
    const after = await job(t, 601);
    assert.equal(after.downloads, 1);
    assert.equal(after.files.length, 1);
    assert.equal(after.epochs.length, 2);
    assert.equal(after.calls.filter(c => c.epoch === after.epochs[0] && c.method === "GET").length, 2, "only the initial and 600 s status reads before park");
    assert.ok(after.calls.some(c => c.method === "GET" && c.epoch !== after.epochs[0]));
    assert.match(after.timeline, /saved.*\.mp4/i);
    const before = await job(t, 599);
    assert.equal(before.epochs.length, 1);
    assert.equal(before.downloads, 1);
    assert.equal(after.usage.total.usd, 0.35, JSON.stringify(after.usage));
    assert.deepEqual(after.usage.lines, before.usage.lines);
    assert.deepEqual(after.usage.total, before.usage.total);
  });

  for (const [mode, state] of [["failed", /delivery failed/i], ["unsupported", /not saved/i], ["changed", /payer/i], ["moved", /workspace/i], ["deleted", /payer/i], ["cancelled", /delivery cancelled/i], ["missing", /delivery failed/i]]) {
    test("a late result with " + mode + " delivery leaves a visible outcome", async (t) => {
      const result = await job(t, 601, mode);
      assert.equal(result.downloads, 0);
      assert.match(result.timeline, state);
      if (["changed", "moved", "deleted"].includes(mode)) assert.equal(result.calls.filter(c => c.epoch !== result.epochs[0]).length, 0);
    });
  }

  for (const mode of ["result-pending", "result-pending-empty", "result-pending-queue", "result-pending-over", "result-pending-declared", "pending-unpriced"]) {
    test(`a result read that is not ready yet after a reclaim keeps the delivery open: a later claim saves it, one submit and one charge (${mode})`, async (t) => {
      const result = await job(t, 601, mode);
      assert.equal(result.downloads, 1, result.timeline);
      assert.equal(result.files.length, 1);
      assert.equal(result.epochs.length, 3, "parked, reclaimed to a result not ready, parked again, reclaimed to the result");
      assert.doesNotMatch(result.timeline, /not saved/i);
      assert.equal(result.usage.total.usd, mode === "pending-unpriced" ? 0 : 0.35, JSON.stringify(result.usage));
    });
  }

  test("a claim lost mid-poll leaves collection to its successor", async (t) => {
    const result = await job(t, 601, "loss");
    assert.equal(result.files.length, 1);
    assert.equal(result.calls.filter(c => c.epoch === result.epochs[1]).length, 1, "no result GET from the stale claim");
    assert.equal(result.calls.filter(c => c.epoch === result.epochs[2]).length, 2);
  });

  test("a repeated explicit collect does not reopen the finished delivery", async (t) => {
    const result = await job(t, 601, "replay");
    assert.equal(result.epochs.length, 1);
    assert.equal(result.downloads, 1);
    assert.equal(result.calls.filter(c => c.method === "GET" && !c.url.endsWith("/status")).length, 1);
  });

  test("releasing the computer aborts the active download and leaves the receipt open", async () => {
    const release = Promise.withResolvers();
    const downloading = Promise.withResolvers();
    const records = [];
    const delivery = new FalDelivery({
      run: "run-1", epoch: 1, now: () => 600_000, signal: new AbortController().signal,
      shortWait: () => true, current: () => true, write: async item => { records.push(item); },
    });
    const deps = { runId: "run-1", workspace: "original", key: () => "fixture" };
    await delivery.execute({ model }, deps, async () => ({ pending: true, model, request_id }), "call");
    const resumed = Promise.withResolvers();
    delivery.bind(() => deps, async (_, { signal }) => {
      downloading.resolve(signal);
      await resumed.promise;
      return { ok: false, refused: "download interrupted" };
    });
    const handBack = delivery.duringHold({}, release.promise);
    const signal = await downloading.promise;
    release.resolve("released");
    await new Promise(resolve => setImmediate(resolve));
    const interrupted = signal.aborted;
    resumed.resolve();
    assert.equal(await handBack, "released");
    assert.equal(interrupted, true, "the download sees release before returning");
    assert.equal(delivery.outstanding, true);
    assert.equal(records.length, 1);

    await delivery.execute({ model, request_id }, deps, async () => ({ ok: true, files: [{ path: "clip.mp4" }] }), "collect");
    assert.equal(delivery.outstanding, false);
    assert.equal(records.length, 2);
    assert.match(records[1].outcome, /saved clip\.mp4/);
  });

  test("a delivery is reused only in its own workspace: every other part of its scope the same, a changed workspace cannot collect it or read its outcome", async () => {
    const deliveryOf = () => {
      const records = [];
      const delivery = new FalDelivery({
        run: "run-1", epoch: 1, now: () => 600_000, signal: new AbortController().signal,
        shortWait: () => true, current: () => true, write: async item => { records.push(item); },
      });
      return { delivery, records };
    };
    // The run, the route, the gateway and the payer's key the same throughout: only the workspace differs.
    const depsIn = (workspace) => ({ runId: "run-1", route: "gateway", base: "https://gateway.invalid", key: () => "fixture", workspace });
    for (const [workspace, resumes] of [["original", true], ["other", false]]) {
      const { delivery, records } = deliveryOf();
      await delivery.execute({ model }, depsIn("original"), async () => ({ pending: true, model, request_id }), "call");
      let reads = 0;
      const answer = await delivery.execute({ model, request_id }, depsIn(workspace), async () => { reads++; return { ok: true, model, request_id, files: [{ path: "clip.mp4" }] }; }, "collect");
      assert.equal(reads, resumes ? 1 : 0, workspace + ": the job is read only in its own workspace");
      assert.equal(answer.ok, resumes, JSON.stringify(answer));
      assert.match(records.at(-1).outcome, resumes ? /saved clip\.mp4/ : /workspace or payer changed/);
      assert.equal(delivery.outstanding, false);
      // Closed: asked again from the same workspace, the answer it saved; from another, refused.
      const again = await delivery.execute({ model, request_id }, depsIn("original"), async () => assert.fail("a closed delivery reads nothing"), "again");
      const elsewhere = await delivery.execute({ model, request_id }, depsIn("other"), async () => assert.fail("a closed delivery reads nothing"), "elsewhere");
      assert.equal(again.ok, resumes, JSON.stringify(again));
      assert.match(elsewhere.refused ?? "", /workspace or payer changed/i, JSON.stringify(elsewhere));
    }
  });

  test("a slow download has the remaining delivery time after the status GET", async (t) => {
    const result = await job(t, 601, "slow");
    assert.equal(result.files.length, 1);
    assert.equal(result.downloads, 1);
  });

  test("an owner still holding the computer receives the file before release", async (t) => {
    const result = await job(t, 601, "owner");
    assert.equal(result.files.length, 1);
    assert.equal(result.epochs.length, 1);
  });

  test("a temporary error on an explicit read leaves the job for a fresh claim", async (t) => {
    const result = await job(t, 601, "transient");
    assert.equal(result.files.length, 1);
    assert.equal(result.epochs.length, 2);
    assert.equal(result.downloads, 1);
  });

  test("an explicit collection during a wake shares the read, save and charge", async (t) => {
    const result = await job(t, 601, "race");
    assert.equal(result.downloads, 1);
    assert.equal(result.calls.filter(c => c.method === "GET" && !c.url.endsWith("/status")).length, 1);
  });

  test("a second park cannot reset the first deadline", async (t) => {
    const result = await job(t, 2101, "twice");
    assert.equal(result.epochs.length, 3);
    assert.equal(result.files.length, 0);
    assert.match(result.timeline, /delivery expired/i);
    assert.ok(result.calls.every(c => c.epoch !== result.epochs[2]));
  });

  test("a held computer is kept through the delivery park, the park's cause on its release, and let go plainly at the end", async (t) => {
    const result = await job(t, 1199, "held");
    assert.equal(result.files.length, 1);
    assert.equal(result.epochs.length, 2);
    assert.deepEqual(result.releases, ["delivery", null]);
  });

  test("a computer not made yet keeps nothing at the delivery park, and none is made for it", async (t) => {
    const result = await job(t, 1199, "lazy");
    assert.equal(result.files.length, 1);
    assert.equal(result.epochs.length, 2);
    assert.deepEqual(result.releases, [null, null], "every release plain: nothing kept");
  });

  test("a held computer shortens the wait to ten minutes from the pending answer", async (t) => {
    const before = await job(t, 1199, "held");
    assert.equal(before.files.length, 1);
    const result = await job(t, 1201, "held");
    assert.equal(result.files.length, 0);
    assert.match(result.timeline, /delivery expired/i);
    assert.ok(result.calls.every(c => c.epoch === result.epochs[0]));
  });

  for (const ready of [1847, 2099, 2101]) {
    test("delivery at " + ready + " seconds respects the first pending time", async (t) => {
      const result = await job(t, ready);
      assert.equal(result.files.length, ready < 2100 ? 1 : 0);
      assert.ok(result.epochs.length > 1);
      if (ready > 2100) {
        assert.match(result.timeline, /delivery expired/i);
        assert.ok(result.calls.every(c => c.epoch === result.epochs[0]));
      }
    });
  }

  for (const mode of ["cancel", "cancel-poll", "cancel-between", "cancel-result", "cancel-save", "steer"]) {
    test(mode + " during collection uses the original run", async (t) => {
      const result = await job(t, 601, mode);
      if (mode === "steer") assert.equal(result.files.length, 1);
      else {
        assert.equal(result.files.length, 0);
        const expected = { cancel: 0, "cancel-poll": 1, "cancel-between": 1, "cancel-result": 2, "cancel-save": 2 };
        assert.equal(result.calls.filter(c => c.epoch !== result.epochs[0]).length, expected[mode]);
        assert.equal(result.downloads, mode === "cancel-save" ? 1 : 0);
      }
    });
  }

  for (const [loss, code] of [["park", 70], ["get", 71], ["save", 72]]) {
    test("a fresh process recovers after a crash at " + loss, async (t) => {
      const db = await stores({ runners: 0 });
      if (db.file.startsWith("pg:")) return t.skip("file-backed process restart");
      const dir = mkdtempSync(join(tmpdir(), "fal-resume-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      await queue(db.server, "run-1");
      for (const [cut, expected] of [[loss, code], ["end", 0]]) {
        const env = { ...process.env, FAL_TEST_CUT: JSON.stringify({ file: db.file, dir, cut, resume: cut === "end" }) };
        delete env.NODE_TEST_CONTEXT;
        const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env, encoding: "utf8", timeout: 60_000 });
        assert.equal(child.status, expected, cut + " " + child.stderr);
      }
      const trace = readFileSync(join(dir, "trace"), "utf8").split("\n");
      assert.equal(trace.filter(s => s === "POST").length, 1);
      assert.equal(trace.filter(s => s === "save").length, 1);
      assert.equal((await runUsageOverStore(db.server, "run-1")).total.usd, 0.35);
    });
  }
}
