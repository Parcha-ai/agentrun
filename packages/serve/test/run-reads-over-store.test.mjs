// The run READ routes over the one store (run-reads-over-store.ts): a run's files through its Workspace, and its browser
// state from its launch, revision and (the seam) its runner's live viewer. Over a real store in a temp dir and a real local
// Workspace, each answers the shape the route answers today.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { openSqliteStore } = await import("../dist/store/index.js");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { launchBody } = await import("../dist/run-launch.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { folderUnsavedKey } = await import("../dist/store/folder-unsaved-mark.js");
const { listRunFiles, readRunFile, runBrowserState, runGraphView, runTimelines } = await import("../dist/run-reads-over-store.js");

const dirs = [];
after(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function freshStore(revisionBody = { instructions: "Answer.", tools: [] }) {
  const store = await openSqliteStore({ file: join(tempDir("agentrun-rr-"), "store.sqlite"), role: "server" });
  after(() => store.close().catch(() => undefined));
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: revisionBody });
  return store;
}

const deps = (over = {}) => ({ env: {}, runWorkspace: async () => null, runFacts: async () => undefined, withheld: async () => false, context: BACKGROUND_CONTEXT, ...over });

// ---- listRunFiles ---------------------------------------------------------------------------------------------------

test("listRunFiles lists a run's files through its Workspace, path-sorted", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const work = tempDir("agentrun-ws-");
  mkdirSync(join(work, "b"));
  writeFileSync(join(work, "a.txt"), "A");
  writeFileSync(join(work, "b", "c.txt"), "C");
  const answer = await listRunFiles(store, "run-1", deps({ runWorkspace: async () => localWorkspace(work) }));
  assert.equal(answer.run_id, "run-1");
  assert.deepEqual(answer.files.map((f) => f.path), ["a.txt", "b/c.txt"]);
  assert.equal(answer.complete, true);
  assert.equal(answer.truncated, false);
});

test("listRunFiles says why files are missing in words cut as the files' names are: a file left out that is named by a held value is named only where the run's view names it, and where the run's end erased its values the reason and the time stand alone", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  await store.settings.put(folderUnsavedKey("run-1"), true);
  const work = tempDir("agentrun-ws-left-out-");
  writeFileSync(join(work, "a.txt"), "A");
  const failed = { reason: "failed", message: "Not saved: cache/held-value-1234.bin is too large.", at: "2026-12-30T11:00:00.000Z", left_out: 3 };
  const listed = (cut, held) => listRunFiles(store, "run-1", deps({ runWorkspace: async () => localWorkspace(work), runFacts: async () => ({ folderSyncFailed: failed }), cutValues: async () => held }), cut);
  assert.deepEqual((await listed(null, { values: ["held-value-1234"] })).folder_sync_failed, failed);
  const cut = await listed("run", { values: ["held-value-1234"] });
  assert.deepEqual([cut.complete, cut.files[0].name, cut.folder_sync_failed], [false, "a.txt", { ...failed, message: "Not saved: cache/[redacted].bin is too large." }]);
  const erased = await listed("run", { values: [], censusDigest: "d" });
  assert.deepEqual([erased.complete, "name" in erased.files[0], erased.folder_sync_failed], [false, false, { reason: "failed", at: failed.at, left_out: 3 }]);
});

test("listRunFiles lists none for a run with no folder", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const answer = await listRunFiles(store, "run-1", deps());
  assert.deepEqual(answer, { run_id: "run-1", files: [], complete: true, truncated: false });
});

test("listRunFiles says a list is not complete, and why, where the run's last save did not land, also one that failed while the folder was read; a run whose saves landed says neither", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  await store.settings.put(folderUnsavedKey("run-1"), true);
  const work = tempDir("agentrun-ws-unsaved-");
  writeFileSync(join(work, "a.txt"), "A");
  const failed = { reason: "failed", message: "The run's final sync failed.", at: "2026-12-30T11:00:00.000Z" };
  /** The list where the run's facts say `said`, one after another as they are asked. */
  const listed = (said, cut) => {
    const facts = [...said];
    return listRunFiles(store, "run-1", deps({ runWorkspace: async () => localWorkspace(work), runFacts: async () => ({ folderSyncFailed: facts.shift() }), cutValues: async () => ({ values: ["held"] }) }), cut);
  };
  for (const cut of [null, "run"]) {
    for (const said of [[failed, failed], [undefined, failed], [failed, undefined]]) {
      const answer = await listed(said, cut);
      assert.deepEqual([answer.files.map((f) => f.path), answer.complete, answer.truncated, answer.folder_sync_failed], [["a.txt"], false, false, failed]);
    }
    const whole = await listed([undefined, undefined], cut);
    assert.deepEqual([whole.complete, "folder_sync_failed" in whole], [true, false]);
  }
});

test("listRunFiles refuses a withheld run (403) before reading any file", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const work = tempDir("agentrun-ws-withheld-");
  writeFileSync(join(work, "secret.txt"), "signed-in page");
  let read = false;
  await assert.rejects(
    () => listRunFiles(store, "run-1", deps({ withheld: async () => true, runWorkspace: async () => { read = true; return localWorkspace(work); } })),
    (e) => e.code === "forbidden",
  );
  assert.equal(read, false, "a withheld run's folder is never opened");
});

test("listRunFiles with cut run names each file under the run's cut, read again after the names are cut; an unreadable cut is 403; another cut 400", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const work = tempDir("agentrun-ws-cut-");
  mkdirSync(join(work, "cache"));
  writeFileSync(join(work, "cache", "held-one.json"), "{}");
  writeFileSync(join(work, "held-two.mp3"), "ID3");
  writeFileSync(join(work, "plain.txt"), "plain");
  // The cut grows while the names are cut (a value saved meanwhile): the names are cut again under the cut after it.
  const cuts = [{ values: ["held-one"] }, { values: ["held-one", "held-two"] }, { values: ["held-one", "held-two"] }];
  let reads = 0;
  const cutValues = async () => cuts[Math.min(reads++, cuts.length - 1)];
  const answer = await listRunFiles(store, "run-1", deps({ runWorkspace: async () => localWorkspace(work), cutValues }), "run");
  assert.deepEqual(answer.files.map((f) => [f.path, f.name]), [["cache/held-one.json", "cache/[redacted].json"], ["held-two.mp3", "[redacted].mp3"], ["plain.txt", "plain.txt"]]);
  assert.ok(reads >= 3, `the cut read again after the names were cut (${reads} reads)`);
  // Without the cut, no name and no cut read.
  let read = false;
  const plain = await listRunFiles(store, "run-1", deps({ runWorkspace: async () => localWorkspace(work), cutValues: async () => { read = true; return { values: [] }; } }));
  assert.ok(plain.files.every((f) => !("name" in f)) && !read);
  await assert.rejects(() => listRunFiles(store, "run-1", deps({ runWorkspace: async () => localWorkspace(work), cutValues: async () => "unreadable" }), "run"), (e) => e.code === "forbidden");
  await assert.rejects(() => listRunFiles(store, "run-1", deps({ runWorkspace: async () => localWorkspace(work) }), "whole"), (e) => e.code === "bad_request");
});

test("listRunFiles with cut run names no file once the run's cut is its census's: a census counts where a value sits in a file's text, never in its name", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const work = tempDir("agentrun-ws-census-");
  // The run named a file by the key its caller handed it; its end erased the key, so the cut no longer holds it.
  writeFileSync(join(work, "handed-key.json"), "{}");
  writeFileSync(join(work, "plain.txt"), "plain");
  const cutValues = async () => ({ values: ["server-key"], censusDigest: "d".repeat(64) });
  const answer = await listRunFiles(store, "run-1", deps({ runWorkspace: async () => localWorkspace(work), cutValues }), "run");
  assert.deepEqual(answer.files.map((f) => [f.path, "name" in f]), [["handed-key.json", false], ["plain.txt", false]]);
  assert.equal(answer.truncated, false);
});

// ---- readRunFile ----------------------------------------------------------------------------------------------------

test("readRunFile stops before opening storage when the client leaves during visibility checks", async () => {
  const res = { destroyed: false };
  await readRunFile({}, "r", "a.txt", {}, res, new URL("http://x/"), deps({
    withheld: async () => { res.destroyed = true; return false; },
    runWorkspace: async () => assert.fail("opened storage after close"),
  }));
});

test("readRunFile starts no further cut, census or worker reads after disconnect", async () => {
  const workspace = {
    list: async () => [{ name: "a.txt", kind: "file", size: 1 }],
    read: async () => Buffer.from("a"),
  };
  for (const stage of ["values", "before census", "census", "worker"]) {
    const res = { destroyed: false };
    const calls = [];
    const store = { runs: { launchWithCensus: async () => {
      calls.push("census");
      res.destroyed = true;
      return { census: null };
    } } };
    await readRunFile(store, "r", "a.txt", {}, res, new URL("http://x/?cut=run"), deps({
      runWorkspace: async () => workspace,
      cutValues: async () => {
        calls.push("values");
        if (stage === "values" || stage === "before census") res.destroyed = true;
        return stage.includes("census") ? { values: [], censusDigest: "a".repeat(64) } : { values: [] };
      },
      cut: async () => { calls.push("worker"); res.destroyed = true; return "a"; },
    }));
    assert.deepEqual(calls, stage === "worker" || stage === "census" ? ["values", stage] : ["values"], stage);
  }
});

test("readRunFile drops drain listeners and never requests the next range after close", async () => {
  let reads = 0;
  const workspace = {
    list: async () => [{ name: "a.txt", kind: "file", size: 3 }],
    read: async () => { reads++; return Uint8Array.of(1); },
  };
  const res = Object.assign(new EventEmitter(), {
    writeHead() {}, end() {},
    write() {
      queueMicrotask(() => {
        this.destroyed = reads === 2;
        this.emit(this.destroyed ? "close" : "drain");
      });
      return false;
    },
  });
  await readRunFile({}, "r", "a.txt", {}, res, new URL("http://x/"), deps({ runWorkspace: async () => workspace }));
  assert.equal(reads, 2);
  assert.deepEqual(res.eventNames(), []);
});

test("readRunFile is 404 for a run with no folder", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  await assert.rejects(
    () => readRunFile(store, "run-1", "a.txt", {}, {}, new URL("http://x/"), deps()),
    (e) => e.code === "not_found" && /no such file/.test(e.message),
  );
});

test("readRunFile refuses a withheld run (403) before streaming", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const work = tempDir("agentrun-ws-withheld2-");
  writeFileSync(join(work, "a.txt"), "signed-in page");
  await assert.rejects(
    () => readRunFile(store, "run-1", "a.txt", {}, {}, new URL("http://x/"), deps({ withheld: async () => true, runWorkspace: async () => localWorkspace(work) })),
    (e) => e.code === "forbidden",
  );
});

test("readRunFile refuses a path that escapes the run's own files", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const work = tempDir("agentrun-ws2-");
  await assert.rejects(() => readRunFile(store, "run-1", "../secret", {}, {}, new URL("http://x/"), deps({ runWorkspace: async () => localWorkspace(work) })));
});

// ---- runBrowserState ------------------------------------------------------------------------------------------------

test("runBrowserState is live with the viewer's link when the runner serves one", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const answer = await runBrowserState(store, "run-1", deps({ liveViewer: async () => ({ viewer: "/v2/runs/run-1/browser/live/v/abc#t=tok" }) }));
  assert.deepEqual(answer, { state: "live", viewer: "/v2/runs/run-1/browser/live/v/abc#t=tok" });
});

test("runBrowserState is off with a reason when the run has no browser tool", async () => {
  const store = await freshStore({ instructions: "Answer.", tools: [] });
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" }, { body: launchBody({ input: { content: "hi" }, title: "t", place: { mode: "runner" } }) });
  const answer = await runBrowserState(store, "run-1", deps());
  assert.deepEqual(answer, { state: "off", reason: "this run's agent has no browser tool" });
});

test("runBrowserState is off when a kept browser plane is unavailable here now", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" }, { body: launchBody({ input: { content: "hi" }, title: "t", place: { mode: "runner" }, plane: { browser: "browserbase" } }) });
  const answer = await runBrowserState(store, "run-1", deps({ env: {} }));
  assert.equal(answer.state, "off");
  assert.equal(typeof answer.reason, "string");
});

// ---- runGraphView ---------------------------------------------------------------------------------------------------

test("runGraphView is 404 for an agentic run (only a workflow run has a graph)", async () => {
  const store = await freshStore();
  await assert.rejects(
    () => runGraphView(store, "run-1", deps({ runFacts: async () => ({ kind: "agentic", status: "working", agentId: "a1", revision: "r1", createdAt: "2026-01-01T00:00:00.000Z", endedAt: null, unshown: false }) })),
    (e) => e.code === "not_found" && /only a workflow run has a graph/.test(e.message),
  );
});

test("runGraphView refuses a run whose output is withheld (403)", async () => {
  const store = await freshStore();
  await assert.rejects(
    () => runGraphView(store, "run-1", deps({ runFacts: async () => ({ kind: "workflow", status: "completed", agentId: "a1", revision: "r1", createdAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:01:00.000Z", unshown: true }) })),
    (e) => e.code === "forbidden" && /nothing the run said is shown/.test(e.message),
  );
});

test("runGraphView is 404 for an unknown run", async () => {
  const store = await freshStore();
  await assert.rejects(
    () => runGraphView(store, "run-x", deps({ runFacts: async () => undefined })),
    (e) => e.code === "not_found",
  );
});

test("runGraphView reads every requested and applied pause pair from the run facts without scanning commands", async () => {
  const store = await freshStore();
  await store.agents.create({ id: "flow", name: "Flow" }, { id: "flow-r1", kind: "workflow", body: { workflow: { v: 2, name: "pause", root: { node: "chain", steps: [] } } } });
  await store.runs.create({ id: "run-flow", agentId: "flow", revisionId: "flow-r1" }, { body: launchBody({ input: {}, title: "pause", place: { mode: "runner" } }) });
  const bounded = new Proxy(store, {
    get(target, key, receiver) {
      if (key === "commands") return async () => { throw new Error("the graph scanned the command history"); };
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const at = "2026-01-01T00:00:00.000Z";
  const rows = [
    ["none", "running", "working", false],
    ["none", "paused", "paused", true],
    ["pause", "running", "working", true],
    ["pause", "paused", "paused", true],
    ["resume", "running", "working", false],
    ["resume", "paused", "paused", false],
    ["none", "running", "completed", false],
  ];
  for (const [requested, applied, status, paused] of rows) {
    const endedAt = status === "completed" ? at : null;
    const graph = await runGraphView(bounded, "run-flow", deps({
      runFacts: async () => ({ kind: "workflow", status, pause: { requested, applied }, agentId: "flow", revision: "flow-r1", createdAt: at, endedAt, unshown: false }),
      cutValues: async () => ({ values: [] }),
    }));
    assert.deepEqual({ status: graph.run.status, paused: graph.run.paused }, { status, paused }, `${requested}/${applied}/${status}`);
  }
});

test("runGraphView uses every terminal status and a stored end to finish the graph", async () => {
  const workflow = { v: 2, name: "finished", root: { node: "chain", steps: [] } };
  const store = await freshStore({ workflow });
  await store.runs.create({ id: "run-flow", agentId: "a1", revisionId: "r1" }, { body: launchBody({ input: {}, title: "finished", place: { mode: "runner" } }) });
  const at = "2026-12-10T00:00:00.000Z";
  const terminal = new Set(["completed", "failed", "cancelled", "stopped", "escalated"]);
  for (const status of ["queued", "working", "paused", "input_required", ...terminal]) {
    for (const endedAt of [null, at]) {
      const graph = await runGraphView(store, "run-flow", deps({
        runFacts: async () => ({ kind: "workflow", status, pause: { requested: "none", applied: "running" }, agentId: "a1", revision: "r1", createdAt: at, endedAt, unshown: false }),
        cutValues: async () => ({ values: [] }),
      }));
      assert.equal(graph.nodes["/root"].status, terminal.has(status) || endedAt !== null ? "not_run" : "pending", `${status}/${endedAt ?? "live"}`);
    }
  }
});

// ---- runTimelines (paging) ------------------------------------------------------------------------------------------

const row = (id, text) => ({ id, kind: "message", agent_label: null, summary: text, text });
const working = { status: "working", state: "working", cost: { usd: 0.5 }, poll_after_ms: 1000 };
/** A timeline reader whose rows and view are mutable fns, polling fast. `store` is unused (both are faked). */
const timeline = (state) => runTimelines({ context: BACKGROUND_CONTEXT, pollMs: 5, timelineRows: async () => state.rows, runView: async () => state.view });

test("a full read from after=0 resets with every row", async () => {
  const tl = timeline({ rows: [row("e1", "a"), row("e2", "b")], view: working });
  const page = await tl.page({}, "run-1", 0, 0, 100);
  assert.equal(page.reset, true);
  assert.deepEqual(page.rows.map((r) => r.id), ["e1", "e2"]);
  assert.equal(page.unchanged, false);
  assert.equal(page.has_more, false);
  assert.equal(page.final, false);
  assert.equal(page.status, "working");
  assert.deepEqual(page.cost, { usd: 0.5 }, "the page carries the run's whole Cost object, not a bare number");
});

test("a page's status is never ahead of its rows: a commit that lands as the status is read is in the rows the page carries", async () => {
  // The run's store as a parked call writes it: the call's row, then the park that makes the run wait. Here the park lands
  // while the page reads the run's view, as a commit can between two reads.
  const store = { rows: [row("e1", "You: add 2 and 3")], view: working };
  const tl = runTimelines({
    context: BACKGROUND_CONTEXT, pollMs: 5,
    // The rows as the store holds them when the read starts (a read is a snapshot), answered a moment later.
    timelineRows: async () => {
      const held = store.rows;
      await new Promise((resolve) => setImmediate(resolve));
      return held;
    },
    runView: async () => {
      store.rows = [...store.rows, row("e2", "add {a: 2, b: 3}")];
      store.view = { ...working, status: "input_required", state: "waiting" };
      return store.view;
    },
  });
  const page = await tl.page({}, "run-1", 0, 0, 100);
  assert.equal(page.status, "input_required");
  assert.equal(page.has_more, false);
  assert.deepEqual(page.rows.map((r) => r.id), ["e1", "e2"], "the waiting call's row comes with the waiting status");
});

test("a read from the cursor with no change is unchanged, no rows, no drops", async () => {
  const tl = timeline({ rows: [row("e1", "a"), row("e2", "b")], view: working });
  const first = await tl.page({}, "run-1", 0, 0, 100);
  const next = await tl.page({}, "run-1", first.next_after, 0, 100);
  assert.equal(next.unchanged, true);
  assert.deepEqual(next.rows, []);
  assert.deepEqual(next.drop, []);
  assert.equal(next.reset, false);
});

test("a new row after the cursor comes as a change, not a reset", async () => {
  const state = { rows: [row("e1", "a")], view: working };
  const tl = timeline(state);
  const first = await tl.page({}, "run-1", 0, 0, 100);
  state.rows = [row("e1", "a"), row("e2", "b")];
  const next = await tl.page({}, "run-1", first.next_after, 0, 100);
  assert.equal(next.reset, false);
  assert.equal(next.unchanged, false);
  assert.deepEqual(next.rows.map((r) => r.id), ["e2"]);
});

test("after a feedback round the live timeline and a fresh read agree: the round's rows, then its learning row, then the usage row", async () => {
  const ended = { status: "completed", state: "idle", cost: { usd: 0.01 }, poll_after_ms: 1000 };
  const typed = (id, kind, text) => ({ ...row(id, text), kind });
  const job = [typed("1:15", "user_message", "You: What is six times seven?"), typed("1:21", "final_answer", "Job answer.")];
  const state = { rows: [...job, typed("1:usage", "usage", "Cost: $0.01"), typed("learning", "learning", "Learned: answer as a number")], view: ended };
  const live = timeline(state);
  // A reader as the console reads: every row it was sent, by id, minus the drops, in seq order.
  const seen = new Map();
  const read = (page) => {
    if (page.reset) seen.clear();
    for (const id of page.drop) seen.delete(id);
    for (const r of page.rows) seen.set(r.id, r);
    return [...seen.values()].sort((a, b) => a.seq - b.seq).map((r) => r.id);
  };
  const first = await live.page({}, "run-1", 0, 0, 100);
  assert.deepEqual(read(first), ["1:15", "1:21", "learning", "1:usage"]);
  // The grade's round: the reviewer's words and the look-back after the job, its learning row changed by what it learned.
  state.rows = [...job, typed("1:27:feedback", "user_message", "You: Review: x"), typed("1:29", "text_block", "Looking back on this run."), typed("1:usage", "usage", "Cost: $0.02"), typed("learning", "learning", "Learned: what the reviewer said")];
  const after = await live.page({}, "run-1", first.next_after, 0, 100);
  const order = ["1:15", "1:21", "1:27:feedback", "1:29", "learning", "1:usage"];
  assert.deepEqual(read(after), order, "the live log: the round's rows, then what it learned");
  const restarted = await timeline(state).page({}, "run-1", 0, 0, 100);
  assert.deepEqual(restarted.rows.map((r) => r.id), order, "a fresh read (a restarted server) reads the same order");
});

test("a page never reads working without the message row the view read it from: the view is read first, then the rows (#2307)", async () => {
  // The run's message is committed between the page's two reads, whichever goes first: the first read sees the journal
  // before it, the second after. A page whose status says working holds the message row the status was read from.
  const message = { id: "e1", kind: "user_message", agent_label: null, summary: "Go.", text: "Go." };
  const queued = { status: "queued", state: "working", cost: { usd: 0 }, poll_after_ms: 1000 };
  let reads = 0;
  let committed = false;
  const read = () => {
    const seen = committed;
    if (++reads === 1) committed = true;
    return seen;
  };
  const tl = runTimelines({ context: BACKGROUND_CONTEXT, pollMs: 5, timelineRows: async () => (read() ? [message] : []), runView: async () => (read() ? working : queued) });
  const page = await tl.page({}, "run-1", 0, 0, 100);
  assert.ok(page.status !== "working" || page.rows.some((one) => one.kind === "user_message"), `a working page holds the message row: ${page.status} ${JSON.stringify(page.rows.map((one) => one.kind))}`);
});

test("an active follower never consumes the cancellation phase under the previous question's waiting status", async () => {
  const question = { ...row("q", "Continue?"), kind: "question" };
  const phase = { ...row("run:cancelled", "Run cancelled"), kind: "phase" };
  let view = { ...working, status: "input_required", state: "idle" };
  let cancel = false;
  const tl = runTimelines({
    context: BACKGROUND_CONTEXT, pollMs: 5,
    runView: async () => view,
    timelineRows: async () => {
      if (!cancel) return [question];
      // The cancel commits after the view read but before the rows. No further journal entry follows.
      view = { ...view, status: "cancelled", poll_after_ms: 0 };
      return [question, phase];
    },
  });
  const first = await tl.page({}, "run-1", 0, 0, 100);
  assert.equal(first.status, "input_required");
  cancel = true;
  const follow = await tl.page({}, "run-1", first.next_after, 1000, 100);
  assert.equal(follow.status, "cancelled");
  assert.deepEqual(follow.rows.map((r) => r.id), ["run:cancelled"]);
  assert.equal(follow.final, true);
  assert.deepEqual((await tl.page({}, "run-1", follow.next_after, 0, 100)).rows, []);
});

test("more changed rows than the limit sets has_more and returns the limit", async () => {
  const tl = timeline({ rows: [row("e1", "a"), row("e2", "b"), row("e3", "c")], view: working });
  const page = await tl.page({}, "run-1", 0, 0, 2);
  assert.equal(page.has_more, true);
  assert.equal(page.rows.length, 2);
});

test("a row no longer present comes as a drop from the cursor", async () => {
  const state = { rows: [row("e1", "a"), row("e2", "b")], view: working };
  const tl = timeline(state);
  const first = await tl.page({}, "run-1", 0, 0, 100);
  state.rows = [row("e1", "a")];
  const next = await tl.page({}, "run-1", first.next_after, 0, 100);
  assert.deepEqual(next.drop, ["e2"]);
});

test("the page is final when the run is terminal and settled", async () => {
  const tl = timeline({ rows: [row("e1", "a")], view: { status: "completed", state: "idle", cost: { usd: 1 }, poll_after_ms: 0 } });
  const page = await tl.page({}, "run-1", 0, 0, 100);
  assert.equal(page.final, true);
  assert.equal(page.status, "completed");
});

test("a queued page changes when a runner takes the run or its claim lapses, though it still reads queued: a long poll on it wakes; a page that shows doesn't change at its claim's release", async () => {
  const queued = { status: "queued", state: "working", cost: null, poll_after_ms: 1000, claim: null };
  const claim = { runner: "r1", epoch: 1, until: "2026-11-28T00:00:30.000Z" };
  const state = { rows: [], view: queued };
  const tl = timeline(state);
  const first = await tl.page({}, "run-1", 0, 0, 100);
  // A long poll on the queued page wakes when a runner claims the run, before any row shows.
  const waiting = tl.page({}, "run-1", first.next_after, 2_000, 100);
  state.view = { ...queued, claim };
  const claimed = await waiting;
  assert.equal(claimed.unchanged, false, "a claim taken is a change");
  assert.deepEqual([claimed.status, claimed.rows], ["queued", []], "still queued, and no row");
  // A renewal (a later until) is no change; the claim's lapse is one.
  state.view = { ...queued, claim: { ...claim, until: "2026-11-28T00:01:00.000Z" } };
  const renewed = await tl.page({}, "run-1", claimed.next_after, 0, 100);
  assert.equal(renewed.unchanged, true, "a renewal is no change");
  const lapsing = tl.page({}, "run-1", renewed.next_after, 2_000, 100);
  state.view = queued;
  assert.equal((await lapsing).unchanged, false, "a lapse is a change");
  // A run that shows (working) adds no change when its claim goes: its status already says what a page reader needs.
  state.rows = [row("e1", "a")];
  state.view = { ...working, claim };
  const shown = await tl.page({}, "run-1", 0, 0, 100);
  state.view = { ...working, claim: null };
  assert.equal((await tl.page({}, "run-1", shown.next_after, 0, 100)).unchanged, true);
});

// ---- what a live run waits on ----------------------------------------------------------------------------

test("a live run's page names what it waits on, from when it was sent; a request sent or answered is a change that wakes it", async () => {
  const sent = { kind: "model", name: "ollama/inkling-2-mini", started_at: "2026-11-23T22:48:36.000Z", input_tokens_max: 17355 };
  const call = { id: "c1", kind: "tool_use", agent_label: null, summary: "web_fetch", text: null, tool_name: "web_fetch", tool_use_id: "call_1", timestamp: "2026-11-23T22:48:35.000Z" };
  const state = { rows: [call], view: working, models: [] };
  const tl = runTimelines({ context: BACKGROUND_CONTEXT, pollMs: 5, timelineRows: async () => state.rows, runView: async () => state.view, inFlight: async () => state.models });
  const first = await tl.page({}, "run-1", 0, 0, 100);
  assert.deepEqual(first.in_flight, [{ kind: "tool", name: "web_fetch", started_at: "2026-11-23T22:48:35.000Z", tool_use_id: "call_1" }], "the call made and not returned");
  // The call returns and a model request leaves: no new row for the request, yet the page changes.
  state.rows = [call, { id: "c1r", kind: "tool_result", agent_label: null, summary: null, text: null, tool_name: "web_fetch", tool_use_id: "call_1", timestamp: "2026-11-23T22:48:36.000Z" }];
  const second = await tl.page({}, "run-1", first.next_after, 0, 100);
  assert.deepEqual(second.in_flight, []);
  state.models = [sent];
  const third = await tl.page({}, "run-1", second.next_after, 0, 100);
  assert.equal(third.unchanged, false, "a request sent is a change");
  assert.deepEqual(third.rows, [], "and no row");
  assert.deepEqual(third.in_flight, [sent]);
  // A long poll waiting on the page wakes when the request is answered.
  const waiting = tl.page({}, "run-1", third.next_after, 2_000, 100);
  state.models = [];
  const woke = await waiting;
  assert.equal(woke.unchanged, false);
  assert.deepEqual(woke.in_flight, []);
});

test("a final run's page waits on nothing, and is not read for it", async () => {
  let asked = 0;
  const tl = runTimelines({ context: BACKGROUND_CONTEXT, pollMs: 5, timelineRows: async () => [], runView: async () => ({ ...working, status: "completed", state: "idle", poll_after_ms: 0 }), inFlight: async () => (asked++, []) });
  const page = await tl.page({}, "run-1", 0, 0, 100);
  assert.deepEqual(page.in_flight, []);
  assert.equal(asked, 0);
});

test("a working run that starts to hold its turn's answer after the last row is a change: a long poll returns on it, and a read after it is unchanged", async () => {
  const state = { rows: [row("e1", "a")], view: { ...working, state: "idle", result: null } };
  const tl = timeline(state);
  const first = await tl.page({}, "run-1", 0, 0, 100);
  setTimeout(() => (state.view = { ...state.view, result: { output: null, final_answer: "a" } }), 30);
  const started = Date.now();
  const woke = await tl.page({}, "run-1", first.next_after, 5_000, 100);
  assert.equal(woke.unchanged, false, "the page says it changed");
  assert.ok(Date.now() - started < 2_000, `woke at the change, not at the bound: ${Date.now() - started} ms`);
  assert.equal((await tl.page({}, "run-1", woke.next_after, 0, 100)).unchanged, true);
});

test("the stopped_at_once mark also makes the file list incomplete", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  await store.settings.put(folderUnsavedKey("run-1"), "stopped_at_once");
  const work = tempDir("agentrun-stopped-at-once-");
  writeFileSync(join(work, "saved.txt"), "Before.");
  const failed = { reason: "failed", message: "Stopped at once.", at: null };
  const list = await listRunFiles(store, "run-1", deps({ runWorkspace: async () => localWorkspace(work), runFacts: async () => ({ folderSyncFailed: failed }) }));
  assert.deepEqual([list.complete, list.folder_sync_failed, list.files.map(f => f.path)], [false, failed, ["saved.txt"]]);
});
