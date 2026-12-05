// A failed workflow run names only the node that failed. A map's body runs pages (a call) and then check (a decision);
// check's decision provider refuses the key (a 401). The run's error and its graph name check alone: never pages, which
// finished for an item, or was cut in another item when check failed. The DSL's durable runner runs on a run's journal
// in the one store (no server); the view and the carry are read back from that journal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { DecisionProviderError, inspectWorkflow } from "@parcha/agentrun-dsl";
import { createWorkflowExtension } from "../dist/workflow/task.js";
import { readWorkflowRun, startWorkflowRevision, workflowCarry } from "../dist/workflow-run.js";
import { storeOn } from "./store-helpers.mjs";
import { FAUX } from "./support.mjs";

const { runModels, FAUX_ENV } = await import("../dist/model.js");

const REFUSED = "the decision provider refused the key (401)";
const MAP = "/root", PAGES = "/root/body/steps/0", CHECK = "/root/body/steps/1";

/** A map over `docs`, at most `concurrency` items at once: pages, then check on what pages read. With `collect`, the map
 *  collects its items' failures and a call, after, follows it. With `sort`, a route by the kind pages read takes check's
 *  place: its branch filing runs the call file, and letter the call post. */
const pagesThenCheck = (concurrency, collect = false, sort = false) => ({
  v: 2, name: "pages-then-check",
  schemas: {
    In: { type: "object", required: ["docs"], properties: { docs: { type: "array", items: { type: "string" } } } },
    Any: {},
    Check: { type: "object", required: ["legit"], properties: { legit: { type: "boolean", description: "Is it a legitimate filing?" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Any", path: "results" },
  root: collect ? { node: "chain", steps: [eachDoc(concurrency, collect), { node: "call", label: "after", via: "tool", tool: "after_tool", args: {}, out: "Any", as: "after", deadline_s: 60 }] } : eachDoc(concurrency, false, sort),
});
const SORT = { node: "route", label: "sort", valuePath: "pages.kind", branches: {
  filing: { body: { node: "call", label: "file", via: "tool", tool: "file_tool", args: {}, out: "Any", as: "filed", deadline_s: 60 } },
  letter: { body: { node: "call", label: "post", via: "tool", tool: "post_tool", args: {}, out: "Any", as: "posted", deadline_s: 60 } },
} };
const eachDoc = (concurrency, collect = false, sort = false) => ({
  node: "map", label: "each", itemsPath: "docs", as: "results", maxConcurrency: concurrency, ...(collect ? { onItemFailure: "collect", failedAs: "failures" } : {}),
  body: { node: "chain", steps: [
    { node: "call", label: "pages", via: "tool", tool: "pages_tool", args: { doc: "{item}" }, out: "Any", as: "pages", deadline_s: 60 },
    sort ? SORT : { node: "judge", label: "check", state: { text: "{pages}" }, out: "Check", as: "check" },
  ] },
});

/**
 * Runs `workflow` over `docs` on a claimed run's journal. pages answers at once for `a`, fails for `fails` (when given),
 * and for any other doc waits until the run cuts it. check is refused with a 401 once every item it waits for has
 * started pages, so the cut siblings are in flight when it fails; with `checkWaits`, check waits until the run cuts it,
 * and `fails` fails only once check is in flight. With `collect`, check is refused as an item failure (a 400) and after
 * fails. With `sort`, pages reads `b` as a filing, so its item's file call runs and waits until the run cuts it, and any
 * other doc as a kind the route has no branch for, once file is in flight. Returns the outcome, the view and the carry.
 */
async function failedRun(t, { docs, concurrency, fails, checkWaits = false, collect = false, sort = false }) {
  const { store } = await storeOn(t);
  const workflow = pagesThenCheck(concurrency, collect, sort);
  await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "workflow", body: { workflow } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  let started = 0, checking = false, filing = false;
  const cut = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const workflows = createWorkflowExtension({
    run: () => ({ adapters: {
      runEffect: async ({ node, input, signal }) => {
        if (node.label === "after") throw new Error("after_tool failed: nothing to file");
        if (node.label === "file") return (filing = true, cut(signal));
        if (sort && input.doc === "b") return { kind: "filing" };
        while (sort && !filing) await new Promise((resolve) => setTimeout(resolve, 5));
        if (sort) return { kind: "receipt" };
        started += 1;
        if (input.doc === fails) {
          while (checkWaits && !checking) await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error(`pages_tool failed: ${fails} is not a PDF`);
        }
        if (input.doc === "a") return { text: "page of a" };
        return cut(signal);
      },
      runJudge: async ({ signal }) => {
        checking = true;
        if (checkWaits) return cut(signal);
        while (started < Math.min(docs.length, concurrency)) await new Promise((resolve) => setTimeout(resolve, 5));
        if (collect) throw new DecisionProviderError("invalid_request", "the decision provider refused the request (400)", { status: 400, attempts: 1 });
        throw new DecisionProviderError("auth", REFUSED, { status: 401, attempts: 1 });
      },
    }, durableNodes: true }),
  });
  const registry = createRegistry();
  registry.install(workflows.extension);
  const { models } = await runModels({ [FAUX_ENV]: FAUX }, undefined, ["default"]);
  const harness = await Harness.open(store.journal(claim), { models, registry, onReport: () => {} }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const run = { runId: "run-1", agentId: "agent-1", revision: { id: "rev-1", kind: "workflow", body: { workflow } } };
  const outcome = await startWorkflowRevision({ harness, workflows, context: BACKGROUND_CONTEXT, run, input: { docs }, tools: inspectWorkflow(workflow).requires.tools });
  const read = { ...run, storage: store.readJournal("run-1") };
  const view = await readWorkflowRun(read, { context: BACKGROUND_CONTEXT });
  const carry = await workflowCarry(read, outcome, { context: BACKGROUND_CONTEXT });
  return { outcome, view, carry };
}

test("a 1-item map whose pages finished and whose check got a 401: the run's error names check alone, and pages reads stopped", async (t) => {
  const { outcome, view, carry } = await failedRun(t, { docs: ["a"], concurrency: 1 });
  assert.equal(outcome.status, "refused", JSON.stringify(outcome));
  assert.deepEqual(carry, { state: "failed", summary: `failed at check: ${REFUSED}` }, "never 'failed at pages, check'");
  assert.equal(view.outcome, "failed");
  assert.deepEqual([view.status[CHECK], view.status[PAGES], view.status[MAP]], ["failed", "stopped", "failed"], JSON.stringify(view.status));
});

test("a 4-item map whose first check got a 401 while three items' pages were in flight: the error names check alone, and the cut pages read stopped", async (t) => {
  const { view, carry } = await failedRun(t, { docs: ["a", "b", "c", "d"], concurrency: 4 });
  assert.deepEqual(carry, { state: "failed", summary: `failed at check: ${REFUSED}` }, "the cut pages are never named");
  assert.deepEqual([view.status[CHECK], view.status[PAGES], view.status[MAP]], ["failed", "stopped", "failed"], JSON.stringify(view.status));
});

test("a call that failed leaves no mark in the journal: the one node left unfinished is named, its cut copies in the other items with it", async (t) => {
  const { view, carry } = await failedRun(t, { docs: ["x", "b", "c"], concurrency: 3, fails: "x" });
  assert.equal(carry.state, "failed");
  assert.match(carry.summary, /^failed at pages: pages_tool failed: x is not a PDF/, carry.summary);
  assert.deepEqual([view.status[PAGES], view.status[CHECK], view.status[MAP]], ["failed", "not-run", "failed"], JSON.stringify(view.status));
});

test("a call that failed while another item's check was in flight: neither unfinished node is named, since the journal can't say which failed, and the map is", async (t) => {
  const { view, carry } = await failedRun(t, { docs: ["a", "x"], concurrency: 2, fails: "x", checkWaits: true });
  assert.equal(carry.state, "failed");
  assert.match(carry.summary, /^failed at each: pages_tool failed: x is not a PDF/, carry.summary);
  assert.deepEqual([view.status[PAGES], view.status[CHECK], view.status[MAP]], ["stopped", "stopped", "failed"], JSON.stringify(view.status));
});

test("a map that collected an item's failed check, then a call after it that failed: the error names the call, never the collected check", async (t) => {
  const { view, carry } = await failedRun(t, { docs: ["a"], concurrency: 1, collect: true });
  assert.equal(carry.state, "failed");
  assert.match(carry.summary, /^each, pages; failed at after: after_tool failed: nothing to file/, carry.summary);
  assert.equal(view.status["/root/steps/1"], "failed", JSON.stringify(view.status));
});

test("an item's route failed while another item's branch call was in flight: the cut call is never named", async (t) => {
  const { view, carry } = await failedRun(t, { docs: ["a", "b"], concurrency: 2, sort: true });
  const SORTED = "/root/body/steps/1", FILE = "/root/body/steps/1/branches/filing/body";
  assert.equal(carry.state, "failed");
  // Two nodes were left unfinished in two items, the route in one and the call in the other. Read without the items,
  // the route holds the call, which was named alone. The journal marks neither: neither is named, the map is, and the
  // failure's own words name the route.
  assert.match(carry.summary, /^failed at each: route node "sort": pages\.kind names no branch/, carry.summary);
  assert.deepEqual([view.status[FILE], view.status[SORTED], view.status[MAP]], ["stopped", "stopped", "failed"], JSON.stringify(view.status));
});
