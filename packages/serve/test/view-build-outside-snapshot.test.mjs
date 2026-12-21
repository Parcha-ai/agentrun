// A run's view is built outside the store's snapshot (read-ahead.ts outsideSnapshot): its reads are made in the snapshot,
// the snapshot commits, and the view is built over the reads it kept, so no transaction stays open while the view's rows
// render. These pin what that keeps and what it promises:
// - the oracle: over a corpus of runs, the view built outside the snapshot is byte-equal to the view built inside one
//   (the old path, reads and build in one snapshot, as readAheadTest.inside builds it), and no read the build makes was missed;
// - the same oracle for an answer kept in memory (kept-answers.ts);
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
const { KeptAnswers } = await import("../dist/kept-answers.js");
const { timelineOf, timelineOfYielding, TIMELINE_YIELD_EVERY } = await import("../dist/timeline/index.js");

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const iso = (ms) => new Date(ms).toISOString();
// A fake canary, never a key of anything's.
const KEY = ["not-a-secret", "held-canary", "0123456789abcdef"].join("-");
const depsOf = (held = []) => ({ origin: "https://run.test", serverSecrets: () => held });

const user = async (journal, text, at) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: text, timestamp: at }] } });
const said = async (journal, text, at, cost = 0.01) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { cost: { total: cost } }, timestamp: at }] } });

const { DECISION_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
const { decisionKey } = await import("../dist/workflow/decisions.js");
const { wireName } = await import("../dist/catalog.js");
const { mcpToolName } = await import("../dist/tool-names.js");

/** A native binding on a remote connector, as /native/connect keeps it (native/binding.ts nativeBindingOf). */
const NATIVE_REMOTE = { runtime: "claude-code", project: "/src/project", selector: { kind: "project" }, machine_id: "machine-1", connected: true, fingerprint: "fp-1", configuration: [], skills: [], mcp_servers: [], issues: [], capabilities: { launch: true }, remote: { connector_id: `rc_${"0".repeat(32)}`, target_id: "target-1" } };
/** An MCP tool whose `mcp__<server>__<tool>` name is too long for a harness: called by its hashed wire name (catalog.ts). */
const LONG_SERVER = "a-documentation-server-with-a-long-name";
const LONG_TOOL = "search_every_page_of_the_documentation";
const sessionDoc = (id, kind, key, value) => ({ type: "document.create", record: { id, kind, scope: { kind: "session" }, history: "latest", fork: "asOf", ...(key !== undefined ? { key } : {}) }, content: { kind: "base", version: 1, value } });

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
  // Running, held by its runner, a browser it charged under an unheld tag: its absorbed lines read its claims' attempts
  // (store-view.ts absorbedOfRecords).
  "running-unheld-browser": async (store) => {
    const { journal } = await started(store);
    const charge = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.browser_charged", data: { tool: "browser", charged_by: "browserbase", seconds: 60, tag: "unheld:bb-raced", final: true } };
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Browse.", T0), await said(journal, "Browsing.", T0 + 1_000), { type: "entry", value: charge }], context);
  },
  // A native run on a remote connector: a factory read observes it through its connector (factory-activity.ts
  // factoryObservation), never its runner.
  "native-remote": async (store) => {
    const { journal } = await started(store, {}, { native: NATIVE_REMOTE });
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Work there.", T0), await said(journal, "Working there.", T0 + 1_000)], context);
  },
  // Looking back after its job ended: running, its job's end kept (lookingBackOf), so every reader serves that end.
  "looking-back": async (store) => {
    const { journal } = await started(store);
    const kept = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.end-of-run.job", data: { end: { state: "ended", outcome: "completed", summary: "Kept." }, endedAt: T0 + 2_000 } };
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Do it.", T0), await said(journal, "Kept.", T0 + 1_000), { type: "entry", value: kept }], context);
  },
  // A connected CLI session's run (launch.cli_learning): observed, never managed.
  cli: async (store) => {
    const { claim, journal } = await started(store, {}, { cli_learning: { runtime: "codex-cli", instructions: "Answer." } });
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "From the terminal.", T0), await said(journal, "Answered.", T0 + 1_000)], context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Answered.", costUsd: 0.01, endedAt: T0 + 2_000 });
  },
  // A call to an MCP tool by its hashed wire name, read back to its catalog name by the run's pin.
  "mcp-hashed": async (store) => {
    await store.agents.pinOnce("rev-1", { [LONG_SERVER]: { tools: [{ name: LONG_TOOL }] } });
    const { claim, journal } = await started(store);
    const name = wireName(mcpToolName(LONG_SERVER, LONG_TOOL));
    const call = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "c1", name, arguments: { query: "pins" } }], usage: { cost: { total: 0 } }, timestamp: T0 + 1_000 }] };
    const result = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.toolResult", model: [{ role: "toolResult", toolCallId: "c1", toolName: name, content: [{ type: "text", text: "Found." }], isError: false, timestamp: T0 + 1_500 }] };
    await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await user(journal, "Search.", T0), { type: "entry", value: call }, { type: "entry", value: result }, await said(journal, "Found it.", T0 + 2_000)], context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Found it.", costUsd: 0.01, endedAt: T0 + 3_000 });
  },
  // A workflow whose decisions booked their own session (DECISION_SESSION) and kept their receipts.
  "workflow-decisions": async (store) => {
    const { claim, journal } = await started(store, {}, { input: {} });
    const [WORKFLOW, DECISIONS] = [await journal.mintId(), await journal.mintId()];
    const writes = [{ type: "conversation", value: { id: ROOT } }, { type: "conversation", value: { id: WORKFLOW } }, { type: "conversation", value: { id: DECISIONS } }];
    const entry = async (conversationId, kind, data, model) => writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, ...(data === undefined ? {} : { data }), ...(model === undefined ? {} : { model }) } });
    await entry(ROOT, "pi.user", undefined, [{ role: "user", content: "Run the workflow.", timestamp: T0 }]);
    await entry(ROOT, "agentrun.session.key", { key: "workflow", conversation: WORKFLOW });
    await entry(ROOT, "agentrun.session.key", { key: DECISION_SESSION, conversation: DECISIONS });
    await entry(WORKFLOW, "runner.request", { turn: 1, model: "m", heldUsd: 0.04 });
    await entry(WORKFLOW, "runner.turn", { turn: 1, usd: 0.01, bookedUsd: 0.01, rule: "answered" });
    await entry(DECISIONS, "runner.request", { turn: 1, model: "decision:jev", heldUsd: 0.02 });
    await entry(DECISIONS, "runner.turn", { turn: 1, usd: 0.02, bookedUsd: 0.02, rule: "answered" });
    const receipt = { id: "d1", node: "check", kind: "judge", provider: "jev", status: "answered", rule: {}, answers: { q: { type: "noul", noul: 0.9 } }, at: iso(T0 + 5), cost_usd: 0.02 };
    writes.push(sessionDoc(await journal.mintId(), "agentrun.decisions.count", undefined, { count: 1 }), sessionDoc(await journal.mintId(), "agentrun.decisions", decisionKey(0), receipt));
    await entry(ROOT, "agentrun.end", { state: "ended", summary: "done", costUsd: 0.03 });
    await commitWrites(journal, writes, context);
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "done", costUsd: 0.03, endedAt: T0 + 10 });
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
async function started(store, extra = {}, launch = {}) {
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Corpus", place: { mode: "runner" }, ...launch } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  return { claim, journal: store.journal(claim) };
}

async function corpusRun(t, name) {
  const { store } = await storeOn(t);
  const workflow = name.startsWith("workflow");
  const body = workflow ? { workflow: { v: 2, name: "decide", root: { node: "chain", steps: [] } } } : name.startsWith("structured") ? { instructions: "Answer.", outputSchema: SCHEMA } : { instructions: "Answer." };
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: workflow ? "workflow" : "agentic", body });
  await CORPUS[name](store);
  return store;
}

const { readAheadTest } = await import("../dist/read-ahead.js");

/** What `build` gives built as it was before: reads and build in one snapshot (read-ahead.ts readAheadTest). */
async function oldPath(build) {
  readAheadTest.inside = true;
  try {
    return await build();
  } finally {
    readAheadTest.inside = false;
  }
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
    if (line.includes("event=read_ahead_")) misses.push(line);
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
    const before = await corpusRun(t, name);
    const old = await oldPath(() => viewOverStore(before, "run-1", depsOf(held)));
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

// A factory read (ViewDeps.factory) reads more: who observes the run now (a connector for a remote native run, else its
// runner), its changes head and a running run's children.
for (const name of ["running", "running-unheld-browser", "native-remote", "looking-back", "cli", "completed"]) {
  test(`the oracle, read for a factory (${name}): byte-equal to the view built inside one snapshot, with no read missed`, async (t) => {
    const deps = { ...depsOf(), factory: true };
    const before = await corpusRun(t, name);
    const old = await oldPath(() => viewOverStore(before, "run-1", deps));
    const fresh = await corpusRun(t, name);
    const { value: now, misses } = await missesOf(() => viewOverStore(fresh, "run-1", deps));
    assert.deepEqual(misses, [], "every read the build made was read ahead");
    assert.equal(JSON.stringify(now), JSON.stringify(old));
    if (name === "native-remote") assert.equal(now.factory?.observation?.basis, "connector", `observed through its connector: ${JSON.stringify(now.factory)}`);
    if (name === "cli") assert.equal(now.factory?.source, "cli", `a CLI session's run: ${JSON.stringify(now.factory)}`);
  });
}

test("no transaction is open while a view's timeline renders, and the common case renders it once and reads the journal once", async (t) => {
  const expected = { queued: 1, completed: 1, parked: 1, running: 1, failed: 1, triggered: 1, long: 1, "long-held": 2, structured: 2, "structured-long": 2 };
  for (const name of Object.keys(CORPUS)) {
    await t.test(name, async (scenario) => {
      const { store, seen } = counted(await corpusRun(scenario, name));
      const renders = await rendersOf(seen, () => viewOverStore(store, "run-1", depsOf(name === "long-held" ? [KEY] : [])));
      assert.deepEqual(renders, Array(expected[name]).fill(0), `${name}: one entry per render, each the snapshots open while it rendered`);
      assert.equal(seen.journals, 1, `${name}: the journal is read once`);
    });
  }
});

const timelineDeps = (held) => ({ serverSecrets: () => held, keyEnv: () => ({}), sealKey: undefined });

for (const name of Object.keys(CORPUS)) {
  test(`the Timeline's oracle (${name}): its rows built outside the snapshot are byte-equal to the rows built inside one, calls whole or not, with no read missed`, async (t) => {
    const deps = timelineDeps(name === "long-held" ? [KEY] : []);
    for (const calls of [false, true]) {
      await t.test(calls ? "whole calls" : "regular calls", async (scenario) => {
        const before = await corpusRun(scenario, name);
        const old = await oldPath(() => servedTimelineRows(deps, before, "run-1", context, calls));
        const fresh = await corpusRun(scenario, name);
        const { value: now, misses } = await missesOf(() => servedTimelineRows(deps, fresh, "run-1", context, calls));
        assert.deepEqual(misses, [], "every read the rows' build made was read ahead");
        assert.equal(JSON.stringify(now), JSON.stringify(old));
        if (name !== "queued") assert.ok(now.length > 0, "rows are served");
        if (name === "triggered") {
          assert.ok(now.some((row) => row.trigger?.name === "Morning digest"), "the trigger on its own entry named as it is now");
          assert.ok(now.some((row) => row.trigger?.name === "Hook relay"), "the trigger a marker named, named as it is now");
        }
      });
    }
  });
}

for (const name of Object.keys(CORPUS)) {
  test(`the kept answer's oracle (${name}): the view and the rows served from memory are byte-equal to the ones built again, and no build ran for them`, async (t) => {
    const held = name === "long-held" ? [KEY] : [];
    const store = await corpusRun(t, name);
    const kept = new KeptAnswers({ store, serverSecrets: () => held }, (sources) => sources);
    for (const [key, build] of [
      ["view", (from) => viewOverStore(from.store, "run-1", { ...depsOf(held), serverSecrets: from.serverSecrets })],
      ["rows", (from) => servedTimelineRows({ ...timelineDeps(held), serverSecrets: from.serverSecrets }, from.store, "run-1", context, false)],
      ["whole rows", (from) => servedTimelineRows({ ...timelineDeps(held), serverSecrets: from.serverSecrets }, from.store, "run-1", context, true)],
    ]) {
      let builds = 0;
      const read = () => kept.read("run-1", key, async (from) => (builds++, { body: await build(from), final: true }));
      const first = String(await read());
      const second = String(await read());
      assert.equal(builds, 1, `${key}: the second read is the kept one`);
      assert.equal(second, first);
      assert.equal(second, JSON.stringify(await build({ store, serverSecrets: () => held })), `${key}: as built with nothing kept`);
    }
  });
}

test("no transaction is open while the Timeline's rows render", async (t) => {
  for (const name of Object.keys(CORPUS)) {
    await t.test(name, async (scenario) => {
      const { store, seen } = counted(await corpusRun(scenario, name));
      const renders = await rendersOf(seen, () => servedTimelineRows(timelineDeps(name === "long-held" ? [KEY] : []), store, "run-1", context));
      assert.ok(renders.length >= 1 && renders.every((open) => open === 0), `${name}: the snapshots open at each render: ${renders}`);
    });
  }
  const { store, seen } = counted(await corpusRun(t, "completed"));
  const old = await rendersOf(seen, () => oldPath(() => servedTimelineRows(timelineDeps([]), store, "run-1", context)));
  assert.ok(old.length >= 1 && old.every((open) => open === 1), `the old path renders under an open snapshot: ${old}`);
});

const { spendsRead } = await import("../dist/store-reads/cap.js");

/** Each time a run's spend is summed over its journal while `run` runs (store-reads/cap.ts spendOverStore), the snapshots
 *  open as it was. */
async function spendsOf(seen, run) {
  const sums = [];
  spendsRead.seen = () => sums.push(seen.open);
  try {
    await run();
  } finally {
    spendsRead.seen = undefined;
  }
  return sums;
}

/** The corpus runs not ended (each reads running: readRun sums its spend so far); every other has its stored cost. */
const NOT_ENDED = new Set(["queued", "parked", "running", "running-unheld-browser", "native-remote", "looking-back"]);

test("a running run's spend is summed once per view read, with no transaction open, and never for the Timeline's rows", async (t) => {
  for (const name of Object.keys(CORPUS)) {
    await t.test(name, async (scenario) => {
      const held = name === "long-held" ? [KEY] : [];
      const { store, seen } = counted(await corpusRun(scenario, name));
      const view = await spendsOf(seen, () => viewOverStore(store, "run-1", depsOf(held)));
      // A running run reads its spend so far (readRun); one that ended reads its stored cost and sums none.
      assert.deepEqual(view, NOT_ENDED.has(name) ? [0] : [], `${name}: the view's sums, each the snapshots open as it summed`);
      const rows = await spendsOf(seen, () => servedTimelineRows(timelineDeps(held), store, "run-1", context));
      assert.deepEqual(rows, [], `${name}: the Timeline's rows sum no spend`);
      const heal = await spendsOf(seen, () => healedOverStore(store, "run-1"));
      assert.ok(heal.every((open) => open === 0), `${name}: the heal's sums, each the snapshots open as it summed: ${heal}`);
    });
  }
});

test("the old path renders inside the snapshot: the counter tells the two apart", async (t) => {
  const { store, seen } = counted(await corpusRun(t, "completed"));
  const renders = await rendersOf(seen, () => oldPath(() => viewOverStore(store, "run-1", depsOf())));
  assert.ok(renders.length >= 1 && renders.every((open) => open === 1), `renders under an open snapshot: ${renders}`);
});

// A run's usage, its cost's parts and its cost's heal are read in one snapshot and built after it too: each over the
// corpus is byte-equal to its old build (reads and build in one snapshot), with no read missed, and no snapshot is open
// when its build starts.
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { runCostOverStore, healedOverStore } = await import("../dist/store-view.js");
const { buildsOutside } = await import("../dist/read-ahead.js");
const OUTSIDE = {
  usage: (store) => runUsageOverStore(store, "run-1"),
  cost: (store) => runCostOverStore(store, "run-1", null),
  // The heal writes the booking's figure; the run's row after it says what it wrote.
  heal: async (store) => ({ healed: await healedOverStore(store, "run-1"), row: await store.runs.get("run-1") }),
};

for (const [build, read] of Object.entries(OUTSIDE)) {
  for (const name of Object.keys(CORPUS)) {
    test(`the ${build} oracle (${name}): built outside the snapshot, byte-equal to its build inside one, with no read missed`, async (t) => {
      const old = await oldPath(async () => read(await corpusRun(t, name)));
      const { value: now, misses } = await missesOf(async () => read(await corpusRun(t, name)));
      assert.deepEqual(misses, [], "every read the build made was read ahead");
      assert.equal(JSON.stringify(now), JSON.stringify(old));
    });
  }

  test(`no transaction is open when a run's ${build} builds; the old path builds it inside one`, async (t) => {
    const starts = (seen) => {
      const open = [];
      buildsOutside.seen = (what) => what === build && open.push(seen.open);
      return open;
    };
    try {
      let built = 0;
      for (const name of Object.keys(CORPUS)) {
        await t.test(name, async (scenario) => {
          const { store, seen } = counted(await corpusRun(scenario, name));
          const open = starts(seen);
          await read(store);
          assert.ok(open.every((count) => count === 0), `${name}: the snapshots open as it built: ${open}`);
          built += open.length;
        });
      }
      assert.ok(built > 0, `the corpus builds a ${build} at least once`);
      const { store, seen } = counted(await corpusRun(t, "completed"));
      const old = starts(seen);
      await oldPath(() => read(store));
      assert.ok(old.length > 0 && old.every((count) => count === 1), `the old path builds under an open snapshot: ${old}`);
    } finally {
      buildsOutside.seen = undefined;
    }
  });
}

// GET /runs/{id} hands a run at work the absorbed figure its view read (atWork): its cost parts then need no journal, and
// the read-ahead takes the same early return, so a polled long run is never scanned for an answer it does not change.
test("a run's cost given its view's absorbed figure: byte-equal to the old path, no read missed, and no more journal reads", async (t) => {
  for (const name of Object.keys(CORPUS)) {
    await t.test(name, async (scenario) => {
      const old = counted(await corpusRun(scenario, name));
      const before = await oldPath(() => runCostOverStore(old.store, "run-1", null, 0));
      const now = counted(await corpusRun(scenario, name));
      const { value: after, misses } = await missesOf(() => runCostOverStore(now.store, "run-1", null, 0));
      assert.deepEqual(misses, [], `${name}: every read the build made was read ahead`);
      assert.equal(JSON.stringify(after), JSON.stringify(before), `${name}: the cost`);
      assert.ok(now.seen.journals <= old.seen.journals, `${name}: the journal reads, ${now.seen.journals} against the old path's ${old.seen.journals}`);
      if (name === "running") assert.equal(now.seen.journals, 0, "a run at work reads no journal");
    });
  }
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

const { outsideSnapshot, readAheadOf, ReadAheadMiss, readAheadSaid, readAheadFallbacks, readPathOf } = await import("../dist/read-ahead.js");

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
  assert.throws(() => one.store.runs.get("b"), (error) => error instanceof ReadAheadMiss && error.read === 'runs.get(s"b")' && !error.message.includes('"b"'));
  assert.throws(() => one.store.readJournal("b"), ReadAheadMiss);
  assert.deepEqual(one.misses, ['runs.get(s"b")', 'readJournal(s"b")']);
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
  assert.deepEqual(why, ["missed runs.get"], "the method path, never its arguments");

  why.length = 0;
  await assert.rejects(outsideSnapshot(counting, ahead, async () => { throw new Error("the build's own"); }, said), /the build's own/);
  assert.deepEqual(why, [], "a build's own error is its own, not a miss");
});

test("a read-ahead that failed is tried once more in a new snapshot and then thrown, never built inside one; the request is told once, its line saying each error's kind, never its message", async () => {
  const { store } = fakeStore();
  let open = 0;
  let snapshots = 0;
  const counting = { ...store, snapshot: async (read) => { open++; snapshots++; try { return await read(store); } finally { open--; } } };
  const why = [];
  const said = (w, fallback) => why.push(`${fallback} ${w}`);
  class StoreDeadline extends Error {
    name = "StoreDeadline";
  }
  const failingTimes = (n) => {
    let left = n;
    return async (s) => {
      await s.runs.get("a");
      if (left-- > 0) throw Object.assign(new StoreDeadline(`deadline reading secret-${left}`), {});
    };
  };
  const openAt = [];
  const build = async (s) => (openAt.push(open), (await s.runs.get("a")).id);

  const once = await outsideSnapshot(counting, failingTimes(1), build, said);
  assert.equal(once, "a");
  assert.deepEqual(openAt, [0], "the second read-ahead built over, outside any snapshot");
  assert.equal(snapshots, 2, "one snapshot per read-ahead, none for a build inside one");
  assert.deepEqual(why, ["failed StoreDeadline"]);

  why.length = 0;
  openAt.length = 0;
  snapshots = 0;
  await assert.rejects(outsideSnapshot(counting, failingTimes(2), build, said), StoreDeadline);
  assert.deepEqual(openAt, [], "never built: not inside a snapshot, not over a failed read-ahead");
  assert.equal(snapshots, 2, "tried twice, no more");
  assert.deepEqual(why, ["failed StoreDeadline"], "one request, told once: the gauge counts requests, not attempts");
  assert.ok(why.every((line) => !line.includes("secret")), "the error's message is never said");

  why.length = 0;
  const coded = Object.assign(new Error("terminating connection, row 42"), { code: "57P01" });
  let left = 1;
  await outsideSnapshot(counting, async (s) => { await s.runs.get("a"); if (left-- > 0) throw coded; }, build, said);
  assert.deepEqual(why, ["failed 57P01"], "a driver's code is the kind");

  // Two kinds in one request: both said, on its one line.
  why.length = 0;
  let tries = 0;
  await assert.rejects(outsideSnapshot(counting, async (s) => { await s.runs.get("a"); throw tries++ === 0 ? new StoreDeadline("x") : coded; }, build, said), (error) => error === coded);
  assert.deepEqual(why, ["failed StoreDeadline+57P01"]);
});

test("a read-ahead's lines say a method path or an error's kind, never a value read or written", () => {
  const lines = [];
  const warn = console.warn;
  console.warn = (line) => lines.push(line);
  const before = { ...readAheadFallbacks };
  try {
    const say = readAheadSaid("view", "run-1");
    const { store } = fakeStore();
    const one = readAheadOf(store);
    one.freeze();
    let missed;
    try {
      one.store.readJournal("sk-canary-0000").records();
    } catch (error) {
      missed = error;
    }
    say(readPathOf(missed.read), "missed");
    assert.ok(missed instanceof ReadAheadMiss && !missed.message.includes("sk-canary"), missed.message);
  } finally {
    console.warn = warn;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^at=\S+ event=read_ahead_missed reader=view run=run-1 read=readJournal$/, "one logfmt line: the method path alone");
  assert.equal(readAheadFallbacks.missed, before.missed + 1);
  readAheadFallbacks.missed = before.missed;
});

test("a read-ahead's keys tell apart every two values a read can: undefined and null, a string and a bigint, NaN and Infinity and null, a string and an object", async () => {
  const seen = [];
  const store = { runs: { get: async (...args) => (seen.push(args), args) } };
  const one = readAheadOf(store);
  const fn = () => {};
  class Cursor {}
  const cursor = new Cursor();
  const pairs = [
    [[undefined], [null]],
    [["5n"], [5n]],
    [[5], ["5"]],
    [[5], [5n]],
    [[NaN], [null]],
    [[Infinity], [null]],
    [[-Infinity], [Infinity]],
    [[0], [-0]],
    [["#1"], [fn]],
    [["#1"], [cursor]],
    [[{ a: undefined }], [{ a: null }]],
    [[{}], [{ a: undefined }]],
    [[[undefined]], [[null]]],
    [[[1, 2]], ["[1,2]"]],
    [[new Date(5)], [5]],
    [[new Date(5)], ["d5"]],
    [[true], ["T"]],
    [["a", "b"], ["a,b"]],
    [["a"], ["a", undefined]],
  ];
  for (const [a, b] of pairs) {
    const one = readAheadOf(store);
    const x = await one.store.runs.get(...a);
    const y = await one.store.runs.get(...b);
    assert.equal(one.reads, 2, `told apart: ${String(a)} and ${String(b)}`);
    assert.notEqual(x, y);
  }
  for (const [a, b] of [[[new Date(5)], [new Date(5)]], [[{ a: 1, b: [1n] }], [{ a: 1, b: [1n] }]], [[fn], [fn]], [[cursor], [cursor]], [[NaN], [NaN]]]) {
    const one = readAheadOf(store);
    await one.store.runs.get(...a);
    await one.store.runs.get(...b);
    assert.equal(one.reads, 1, `the same read: ${String(a)}`);
  }
  const copy = readAheadOf(store);
  await copy.store.runs.get(new Cursor());
  await copy.store.runs.get(new Cursor());
  assert.equal(copy.reads, 2, "an object of a class is its identity: an equal copy is another read");
  const cycle = { a: 1 };
  cycle.self = cycle;
  const looped = readAheadOf(store);
  await looped.store.runs.get(cycle);
  await looped.store.runs.get(cycle);
  assert.equal(looped.reads, 1, "a value that holds itself is keyed, and keyed the same each time");
  void one;
});

test("a journal reader the read-ahead opened stays open through the build however often it is closed, and release closes it once", async () => {
  const closes = [];
  let records = 0;
  const reader = (id) => ({ records: async () => (records++, [id]), close: async (context) => void closes.push([id, context]) });
  const store = { readJournal: (id) => reader(id), runs: { get: async (id) => ({ id }) } };
  const one = readAheadOf(store);
  const r = one.store.readJournal("r");
  assert.deepEqual(await r.records(), ["r"]);
  await r.close();
  assert.deepEqual(await one.store.readJournal("r").records(), ["r"], "closed in the read-ahead, read again: kept");
  await one.store.readJournal("r").close();
  assert.deepEqual(closes, [], "its close is answered, the journal left open");
  await one.release();
  assert.deepEqual(closes, [["r", undefined]], "release closes each reader once");
  one.freeze();
  assert.deepEqual(await one.store.readJournal("r").records(), ["r"], "frozen, the kept read still answers");
  await one.store.readJournal("r").close();
  assert.equal(records, 1);
  assert.deepEqual(closes, [["r", undefined]]);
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
  const old = await oldPath(() => viewOverStore(store, "run-1", depsOf()));
  assert.deepEqual([...misses, ...again], []);
  assert.notEqual(first.status, second.status, `the second view reads the run ended: ${first.status} then ${second.status}`);
  assert.ok(JSON.stringify(second).includes("Done now.") && !JSON.stringify(first).includes("Done now."));
  assert.equal(JSON.stringify(second), JSON.stringify(old), "the view after the write is the old path's then");
});

// An unchanged run read again takes the rows its last read rendered (store-reads/journal.ts rendersKept): the same bytes.
test("a run read again unchanged: its view and its Timeline's rows are byte-equal, and the rows render nothing again", async (t) => {
  for (const name of Object.keys(CORPUS)) {
    await t.test(name, async (scenario) => {
      const held = name === "long-held" ? [KEY] : [];
      const store = await corpusRun(scenario, name);
      const view = await viewOverStore(store, "run-1", depsOf(held));
      const rows = await servedTimelineRows(timelineDeps(held), store, "run-1", context);
      const again = await rendersOf({ open: 0 }, async () => {
        assert.equal(JSON.stringify(await viewOverStore(store, "run-1", depsOf(held))), JSON.stringify(view), `${name}: the view`);
      });
      // A structured answer's Whole (unredacted, never kept) is rendered for each read; the run's rows are not.
      assert.equal(again.length, name.startsWith("structured") ? 1 : 0, `${name}: the view's renders read again: ${again.length}`);
      const rowsAgain = await rendersOf({ open: 0 }, async () => {
        assert.equal(JSON.stringify(await servedTimelineRows(timelineDeps(held), store, "run-1", context)), JSON.stringify(rows), `${name}: the rows`);
      });
      assert.deepEqual(rowsAgain, [], `${name}: the rows read again render nothing`);
    });
  }
});

test("overlapping views borrow only a matching frozen journal and keep their own snapshot", async () => {
  let head = 1, opens = 0, snapshots = 0;
  const store = {
    snapshot: async (read) => {
      const at = head;
      const command = ++snapshots;
      return read({
        runs: { timelineActivity: async () => [at, "running", 1, "runner", null] },
        commands: async () => [command],
        readJournal: () => {
          opens++;
          return { scanEntries: async () => [at], close: async () => {} };
        },
      });
    },
  };
  const read = async (s) => [await s.readJournal("r").scanEntries(), await s.commands("r")];
  const view = (build = read, since = 0) => outsideSnapshot(store, read, build, assert.fail, { runId: "r", since });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const first = view(async (s) => {
    started.resolve();
    await gate.promise;
    return read(s);
  });
  await started.promise;
  try {
    const answers = await Promise.all(Array.from({ length: 9 }, () => view()));
    assert.equal(opens, 1);
    assert.deepEqual(answers, Array.from({ length: 9 }, (_, i) => [[1], [i + 2]]));
    await view(read, 1);
    assert.equal(opens, 2, "forgotten between reads");
    head++;
    assert.deepEqual(await view(), [[2], [12]]);
    assert.equal(opens, 3, "commit after the first snapshot");
    await assert.rejects(view(() => { throw new Error("broken build"); }), /broken build/);
  } finally {
    gate.resolve();
  }
  assert.deepEqual(await first, [[1], [1]]);
  await view();
  assert.equal(opens, 5, "no journal retained after the build");
});

test("a follower that catches a missing journal scan retries only its own build", async () => {
  const store = {
    snapshot: (read) => read({
      runs: { timelineActivity: async () => [1, "running", 1, null, null] },
      readJournal: () => ({ scanEntries: async (n) => [n], close: async () => {} }),
    }),
  };
  const options = { runId: "r", since: 0 };
  const ahead = (s) => s.readJournal("r").scanEntries(1);
  const gate = Promise.withResolvers();
  const leader = outsideSnapshot(store, ahead, async (s) => {
    await gate.promise;
    return ahead(s);
  }, assert.fail, options);
  const misses = [];
  try {
    const result = await outsideSnapshot(store, ahead, async (s) => {
      try { return await s.readJournal("r").scanEntries(2); }
      catch { return []; }
    }, (...args) => misses.push(args), options);
    assert.deepEqual(result, [2]);
    assert.deepEqual(misses, [["readJournal.scanEntries", "missed"]]);
  } finally {
    gate.resolve();
  }
  assert.deepEqual(await leader, [1]);
});
