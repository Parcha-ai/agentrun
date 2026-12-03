// A run's view is built outside the store's snapshot (read-ahead.ts outsideSnapshot): its reads are made in the snapshot,
// the snapshot commits, and the view is built over the reads it kept, so no transaction stays open while the view's rows
// render. These pin what that keeps and what it promises:
// - the oracle: over a corpus of runs, the view built outside the snapshot is byte-equal to the view built inside one
//   (the old path, which the build takes again when the read-ahead fails), and no read the build makes was missed;
// - no transaction is open while any of a view's timelines renders;
// - one render of the run's timeline in the common case, two when a structured answer or a cut final answer asks for the
//   run whole (the two share one Whole), and one journal read;
// - the Whole is never served, logged or made text;
// - a long run's rows render letting the event loop run, the same rows as timelineOf.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn, T0 } from "./store-helpers.mjs";

const { viewOverStore } = await import("../dist/store-view.js");
const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { timelineRenders, Whole, WholeRefused } = await import("../dist/store-reads/journal.js");
const { timelineOf, timelineOfYielding, TIMELINE_YIELD_EVERY } = await import("../dist/timeline/index.js");

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const iso = (ms) => new Date(ms).toISOString();
// A fake canary, never a key of anything's.
const KEY = ["not-a-secret", "held-canary", "0123456789abcdef"].join("-");
const depsOf = (held = []) => ({ origin: "https://run.test", serverSecrets: () => held });

const user = async (journal, text, at) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: text, timestamp: at }] } });
const said = async (journal, text, at, cost = 0.01) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { cost: { total: cost } }, timestamp: at }] } });

const SCHEMA = { type: "object", properties: { n: { type: "number" }, note: { type: "string" } }, required: ["n"] };

/** The corpus: runs a view reads differently, each in a store of its own. `held`: the values the server never shows. */
const CORPUS = {
  // Asked nothing yet: no claim, no journal.
  queued: async (store) => {
    await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Queued", place: { mode: "runner" } } });
  },
  // Ended with a short answer: the common case.
  completed: async (store) => {
    const { claim, journal } = await started(store);
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Say hi.", T0), await said(journal, "Hi.", T0 + 1_000)], context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Hi.", costUsd: 0.01, endedAt: T0 + 2_000 });
  },
  // Parked on a tool call's approval, its claim let go.
  parked: async (store) => {
    const { claim, journal } = await started(store);
    const call = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "c1", name: "web_fetch", arguments: { url: "https://example.test" } }], usage: { cost: { total: 0 } }, timestamp: T0 + 1_000 }] };
    const ask = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.ask", data: { callId: "c1", tool: "web_fetch", args: { url: "https://example.test" }, requestedAt: iso(T0 + 1_500), price: 0.02 } };
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Fetch it.", T0), { type: "entry", value: call }, { type: "entry", value: ask }], context);
    await store.release(claim);
  },
  // Running, held by its runner, a person's message and a cancel asked.
  running: async (store) => {
    const { journal } = await started(store);
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Work.", T0), await said(journal, "Working.", T0 + 1_000)], context);
    await store.command("run-1", { kind: "steer", body: { message: "Faster." } });
    await store.command("run-1", { kind: "cancel", body: {} });
  },
  // Failed partway, a call it made to an MCP tool left open (its rows read the run's catalog: its pins).
  failed: async (store) => {
    const { claim, journal } = await started(store);
    const call = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "c1", name: "mcp__docs__search", arguments: { query: "pins" } }], usage: { cost: { total: 0 } }, timestamp: T0 + 1_000 }] };
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Try.", T0), { type: "entry", value: call }], context);
    await store.runs.update(claim, { state: "failed", summary: "It broke.", endedAt: T0 + 2_000 });
  },
  // A final answer longer than a row shows, a held value past the row's cut: the view serves it whole, cut of the value.
  "long-held": async (store) => {
    const { claim, journal } = await started(store);
    const text = `${"a".repeat(3_000)} ${KEY} ${"b".repeat(2_000)}`;
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Write long.", T0), await said(journal, text, T0 + 1_000)], context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Long.", costUsd: 0.01, endedAt: T0 + 2_000 });
  },
  // A structured answer: the view reads it from the run rendered whole.
  structured: async (store) => {
    const { claim, journal } = await started(store, { outputSchema: SCHEMA });
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Count.", T0), await said(journal, JSON.stringify({ n: 42 }), T0 + 1_000)], context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "42", costUsd: 0.01, endedAt: T0 + 2_000 });
  },
  // A structured answer longer than a row shows: the structured answer and the served answer read the same Whole.
  "structured-long": async (store) => {
    const { claim, journal } = await started(store, { outputSchema: SCHEMA });
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Count long.", T0), await said(journal, JSON.stringify({ n: 7, note: "c".repeat(4_000) }), T0 + 1_000)], context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "7", costUsd: 0.01, endedAt: T0 + 2_000 });
  },
  // Fired by triggers: one named on its own entry, one by a marker before the message; their rows name each by its name now.
  triggered: async (store) => {
    for (const [id, name] of [["trg-1", "Morning digest"], ["trg-2", "Hook relay"]]) await store.triggers.create({ id, agentId: "agent-1", name, enabled: false, source: { kind: "schedule", every_s: 600 }, target: { kind: "start_run", agent_id: "agent-1", input: { content: "Answer." } }, nextAt: null, catchupWindowS: 0 });
    const { claim, journal } = await started(store);
    const fired = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", data: { origin: { kind: "trigger", trigger_id: "trg-1", source: "schedule", owner: true } }, model: [{ role: "user", content: "Digest the news.", timestamp: T0 }] };
    const marker = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.message_origin", data: { origin: { kind: "trigger", trigger_id: "trg-2", source: "webhook", owner: false }, text: "A push landed." } };
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: fired }, await said(journal, "Digested.", T0 + 1_000), { type: "entry", value: marker }, await user(journal, "A push landed.", T0 + 2_000), await said(journal, "Seen.", T0 + 3_000)], context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Seen.", costUsd: 0.02, endedAt: T0 + 4_000 });
  },
  // A long run: more entries than a render goes between yields.
  long: async (store) => {
    const { claim, journal } = await started(store);
    const writes = [{ type: "conversation", value: { id: ROOT } }];
    for (let i = 0; i < 300; i++) writes.push(await user(journal, `Step ${i}.`, T0 + i * 10), await said(journal, `Done ${i}.`, T0 + i * 10 + 5, 0.001));
    await commitWrites(journal, writes, context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", costUsd: 0.3, endedAt: T0 + 10_000 });
  },
};

/** The agent (its revision's body with `extra`) and run-1, claimed. */
async function started(store, extra = {}) {
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Corpus", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  return { claim, journal: store.journal(claim) };
}

async function corpusRun(t, name) {
  const { store } = await storeOn(t);
  const body = name.startsWith("structured") ? { instructions: "Answer.", outputSchema: SCHEMA } : { instructions: "Answer." };
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body });
  await CORPUS[name](store);
  return store;
}

/** `store`, whose read-ahead snapshot fails, so the view is built as it was before: reads and build in one snapshot. */
function oldPath(store) {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "snapshot") return typeof value === "function" ? value.bind(target) : value;
      return async (read) => {
        const answer = await value.call(target, read);
        if (answer !== null && typeof answer === "object" && typeof answer.freeze === "function") throw new Error("the oracle's old path");
        return answer;
      };
    },
  });
}

/** `store`, counting what reaches it: `open` snapshots now, `journals` the journal reads made (readJournal, inside a
 *  snapshot or not). */
function counted(store) {
  const seen = { open: 0, journals: 0 };
  const wrap = (target) =>
    new Proxy(target, {
      get(of, prop) {
        const value = Reflect.get(of, prop, of);
        if (typeof value !== "function") return value;
        if (prop === "readJournal") return (...args) => (seen.journals++, value.apply(of, args));
        if (prop === "snapshot")
          return async (read) => {
            seen.open++;
            try {
              return await value.call(of, (inside) => read(wrap(inside)));
            } finally {
              seen.open--;
            }
          };
        return value.bind(of);
      },
    });
  return { store: wrap(store), seen };
}

/** What `run` printed as a read-ahead miss while it ran. */
async function missesOf(run) {
  const misses = [];
  const warn = console.warn;
  console.warn = (...args) => {
    const line = args.join(" ");
    if (line.includes("_read_ahead_miss")) misses.push(line);
    else warn(...args);
  };
  try {
    return { value: await run(), misses };
  } finally {
    console.warn = warn;
  }
}

/** How many times the run's timeline renders while `run` runs, and whether a snapshot was open at each. */
async function rendersOf(seen, run) {
  const renders = [];
  timelineRenders.seen = () => renders.push(seen.open);
  try {
    await run();
  } finally {
    timelineRenders.seen = undefined;
  }
  return renders;
}

for (const name of Object.keys(CORPUS)) {
  test(`the oracle (${name}): the view built outside the snapshot is byte-equal to the view built inside one, with no read missed`, async (t) => {
    const held = name === "long-held" ? [KEY] : [];
    const old = await viewOverStore(oldPath(await corpusRun(t, name)), "run-1", depsOf(held));
    const fresh = await corpusRun(t, name);
    const { value: now, misses } = await missesOf(() => viewOverStore(fresh, "run-1", depsOf(held)));
    assert.ok(old, "the old path builds a view");
    assert.deepEqual(misses, [], "every read the build made was read ahead");
    assert.equal(JSON.stringify(now), JSON.stringify(old));
    if (name === "long-held") {
      assert.ok(!JSON.stringify(now).includes(KEY), "the held value is cut from the view");
      assert.match(now.result.final_answer, /^a{3000} \[redacted\] b{2000}$/, "the answer is served whole, cut of the held value");
      // The Timeline serves the answer row whole too (wholeAnswers), through the run's redactor: never the Whole's text.
      const rows = await servedTimelineRows({ serverSecrets: () => held, keyEnv: () => ({}) }, fresh, "run-1", {});
      assert.ok(!JSON.stringify(rows).includes(KEY), "the held value is cut from the Timeline's answer row");
      assert.match(rows.findLast((row) => row.kind === "final_answer")?.text ?? "", /^a{3000} \[redacted\] b{2000}$/);
    }
    if (name.startsWith("structured")) assert.equal(now.result.structured_output?.n ?? now.result.output?.n, name === "structured" ? 42 : 7, `the structured answer: ${JSON.stringify(now.result)}`);
  });
}

test("no transaction is open while a view's timeline renders, and the common case renders it once and reads the journal once", async (t) => {
  const expected = { queued: 1, completed: 1, parked: 1, running: 1, failed: 1, triggered: 1, long: 1, "long-held": 2, structured: 2, "structured-long": 2 };
  for (const name of Object.keys(CORPUS)) {
    const { store, seen } = counted(await corpusRun(t, name));
    const renders = await rendersOf(seen, () => viewOverStore(store, "run-1", depsOf(name === "long-held" ? [KEY] : [])));
    assert.deepEqual(renders, Array(expected[name]).fill(0), `${name}: one entry per render, each the snapshots open while it rendered`);
    assert.equal(seen.journals, 1, `${name}: the journal is read once`);
  }
});

const timelineDeps = (held) => ({ serverSecrets: () => held, keyEnv: () => ({}), sealKey: undefined });

for (const name of Object.keys(CORPUS)) {
  test(`the Timeline's oracle (${name}): its rows built outside the snapshot are byte-equal to the rows built inside one, calls whole or not, with no read missed`, async (t) => {
    const deps = timelineDeps(name === "long-held" ? [KEY] : []);
    for (const calls of [false, true]) {
      const old = await servedTimelineRows(deps, oldPath(await corpusRun(t, name)), "run-1", context, calls);
      const fresh = await corpusRun(t, name);
      const { value: now, misses } = await missesOf(() => servedTimelineRows(deps, fresh, "run-1", context, calls));
      assert.deepEqual(misses, [], "every read the rows' build made was read ahead");
      assert.equal(JSON.stringify(now), JSON.stringify(old));
      if (name !== "queued") assert.ok(now.length > 0, "rows are served");
      if (name === "triggered") {
        assert.ok(now.some((row) => row.trigger?.name === "Morning digest"), "the trigger on its own entry named as it is now");
        assert.ok(now.some((row) => row.trigger?.name === "Hook relay"), "the trigger a marker named, named as it is now");
      }
    }
  });
}

test("no transaction is open while the Timeline's rows render", async (t) => {
  for (const name of Object.keys(CORPUS)) {
    const { store, seen } = counted(await corpusRun(t, name));
    const renders = await rendersOf(seen, () => servedTimelineRows(timelineDeps(name === "long-held" ? [KEY] : []), store, "run-1", context));
    assert.ok(renders.length >= 1 && renders.every((open) => open === 0), `${name}: the snapshots open at each render: ${renders}`);
  }
  const { store, seen } = counted(await corpusRun(t, "completed"));
  const old = await rendersOf(seen, () => servedTimelineRows(timelineDeps([]), oldPath(store), "run-1", context));
  assert.ok(old.length >= 1 && old.every((open) => open === 1), `the old path renders under an open snapshot: ${old}`);
});

test("the old path renders inside the snapshot: the counter tells the two apart", async (t) => {
  const { store, seen } = counted(await corpusRun(t, "completed"));
  const renders = await rendersOf(seen, () => viewOverStore(oldPath(store), "run-1", depsOf()));
  assert.ok(renders.length >= 1 && renders.every((open) => open === 1), `renders under an open snapshot: ${renders}`);
});

test("a Whole is never served, logged or made text; its readers take its text", () => {
  const whole = new Whole([
    { id: "a", kind: "final_answer", text: "first" },
    { id: "a", kind: "final_answer", text: `last ${KEY}` },
    { id: "b", kind: "usage", text: null },
  ]);
  assert.throws(() => JSON.stringify(whole), WholeRefused);
  assert.throws(() => JSON.stringify({ rows: whole }), WholeRefused);
  assert.throws(() => String(whole), WholeRefused);
  assert.throws(() => `${whole}`, WholeRefused);
  assert.throws(() => whole + "", WholeRefused);
  assert.throws(() => inspect(whole), WholeRefused);
  assert.throws(() => console.log(whole), WholeRefused);
  assert.equal(whole.textOf("a"), `last ${KEY}`, "a row's text is its last row of that id");
  assert.equal(whole.textOf("b"), null);
  assert.equal(whole.textOf("c"), undefined);
  assert.equal(whole.readWith((rows) => rows.at(-1).kind), "usage");
  assert.deepEqual(Object.keys(whole), [], "no rows to walk");
});

test("a long run's rows render letting the event loop run, the same rows as timelineOf", async () => {
  const entries = [];
  for (let i = 0; i < TIMELINE_YIELD_EVERY * 3; i++) entries.push({ id: `e${i}`, conversationId: ROOT, kind: i % 2 ? "pi.assistant" : "pi.user", model: [i % 2 ? { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Done ${i}.` }], usage: { cost: { total: 0.001 } }, timestamp: T0 + i } : { role: "user", content: `Step ${i}.`, timestamp: T0 + i }] });
  // The last a call never answered: a settled rendering ends it as interrupted.
  entries.push({ id: "open-call", conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "c-open", name: "web_fetch", arguments: { url: "https://example.test" } }], usage: { cost: { total: 0 } }, timestamp: T0 + 10_000 }] });
  let ran = 0;
  const tick = () => {
    ran++;
    if (ran < 1_000) timer = setImmediate(tick);
  };
  let timer = setImmediate(tick);
  const rows = await timelineOfYielding(entries, { settled: true });
  const during = ran;
  clearImmediate(timer);
  assert.ok(during >= 2, `the event loop ran while the rows rendered (${during} turns)`);
  assert.deepEqual(rows, timelineOf(entries, { settled: true }));
  assert.notDeepEqual(rows, timelineOf(entries, {}), "the call left open is ended in the settled rows");
  assert.equal(TIMELINE_YIELD_EVERY, 256);
});

const { outsideSnapshot, readAheadOf, ReadAheadMiss } = await import("../dist/read-ahead.js");

/** A store-shaped object whose reads count and answer with their arguments; `snapshot` hands it to its callback. */
function fakeStore() {
  const calls = [];
  const store = {
    origin: { id: "origin" },
    runs: { get: async (id) => (calls.push(`runs.get ${id}`), { id }) },
    readJournal: (id) => (calls.push(`readJournal ${id}`), { records: async () => (calls.push(`records ${id}`), [id]) }),
    snapshot: async (read) => read(store),
  };
  return { store, calls };
}

test("a read-ahead keeps each read by its path and arguments, and once frozen, a read it did not keep throws and is named", async () => {
  const { store, calls } = fakeStore();
  const one = readAheadOf(store);
  assert.equal(one.store.origin, store.origin, "origin passes through");
  const first = one.store.runs.get("a");
  assert.equal(one.store.runs.get("a"), first, "the same read asked again is the same answer");
  assert.deepEqual(await first, { id: "a" });
  assert.deepEqual(await one.store.readJournal("a").records(), ["a"]);
  assert.equal(one.reads, 3);
  one.freeze();
  assert.deepEqual(await one.store.runs.get("a"), { id: "a" }, "a kept read is served frozen");
  assert.deepEqual(await one.store.readJournal("a").records(), ["a"], "a kept reader's kept read is served frozen");
  assert.throws(() => one.store.runs.get("b"), (error) => error instanceof ReadAheadMiss && error.read === 'runs.get("b")');
  assert.throws(() => one.store.readJournal("b"), ReadAheadMiss);
  assert.deepEqual(one.misses, ['runs.get("b")', 'readJournal("b")']);
  assert.deepEqual(calls, ["runs.get a", "readJournal a", "records a"], "frozen, nothing reaches the store");
});

test("outsideSnapshot builds over the kept reads after the snapshot; a miss, even one the build swallowed, builds again inside one", async () => {
  const { store } = fakeStore();
  let open = 0;
  const counting = { ...store, snapshot: async (read) => { open++; try { return await read(store); } finally { open--; } } };
  const why = [];
  const ahead = async (s) => void (await s.runs.get("a"));
  const openAt = [];
  const said = (w, fallback) => why.push(`${fallback} ${w}`);
  const built = await outsideSnapshot(counting, ahead, async (s) => (openAt.push(open), (await s.runs.get("a")).id), said);
  assert.equal(built, "a");
  assert.deepEqual(openAt, [0], "built with no snapshot open");
  assert.deepEqual(why, []);

  openAt.length = 0;
  const swallowed = await outsideSnapshot(counting, ahead, async (s) => {
    openAt.push(open);
    try {
      await s.runs.get("b");
    } catch {}
    return "built";
  }, said);
  assert.equal(swallowed, "built");
  assert.deepEqual(openAt, [0, 1], "built again inside a snapshot");
  assert.deepEqual(why, ['missed runs.get("b")']);

  why.length = 0;
  await assert.rejects(outsideSnapshot(counting, ahead, async () => { throw new Error("the build's own"); }, said), /the build's own/);
  assert.deepEqual(why, [], "a build's own error is its own, not a miss");

  const failing = await outsideSnapshot(counting, async () => { throw new Error("read failed"); }, async (s) => (await s.runs.get("z")).id, said);
  assert.equal(failing, "z");
  assert.deepEqual(why, ["failed read: read failed"], "a read ahead that failed is told apart from a miss");
});

test("a read-ahead's record is its own snapshot's: two with equal reads over two moments answer each its own, and a frozen one never reads another's", async () => {
  const at = (moment) => ({ runs: { get: async (id) => ({ id, moment }) } });
  const before = readAheadOf(at("before"));
  const after = readAheadOf(at("after"));
  await before.store.runs.get("a");
  await after.store.runs.get("a");
  before.freeze();
  after.freeze();
  assert.deepEqual(await before.store.runs.get("a"), { id: "a", moment: "before" });
  assert.deepEqual(await after.store.runs.get("a"), { id: "a", moment: "after" }, "equal path and arguments, its own moment's answer");
  const fresh = readAheadOf(at("later"));
  fresh.freeze();
  assert.throws(() => fresh.store.runs.get("a"), ReadAheadMiss, "a new read-ahead keeps nothing another kept");
});

test("each view reads ahead in its own snapshot: a view after a write sees the write, as the old path does then", async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  const { claim, journal } = await started(store);
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Work.", T0), await said(journal, "Working.", T0 + 1_000)], context);
  const { value: first, misses } = await missesOf(() => viewOverStore(store, "run-1", depsOf()));
  await commitWrites(journal, [await said(journal, "Done now.", T0 + 2_000)], context);
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done now.", costUsd: 0.02, endedAt: T0 + 3_000 });
  const { value: second, misses: again } = await missesOf(() => viewOverStore(store, "run-1", depsOf()));
  const old = await viewOverStore(oldPath(store), "run-1", depsOf());
  assert.deepEqual([...misses, ...again], []);
  assert.notEqual(first.status, second.status, `the second view reads the run ended: ${first.status} then ${second.status}`);
  assert.ok(JSON.stringify(second).includes("Done now.") && !JSON.stringify(first).includes("Done now."));
  assert.equal(JSON.stringify(second), JSON.stringify(old), "the view after the write is the old path's then");
});
