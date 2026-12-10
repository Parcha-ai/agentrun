import { workflowGraph } from "@dsl/graph";
import { describe, expect, it } from "vitest";
import { BATCH_MID, batchPausedRun, batchRunAt, kybRun } from "@/demo/dwf/runs";
import { elapsedNow, type Effect, headerStatus, isFinal, itemCounts, itemLabel, itemOutcome, itemStates, type RunGraph, runMarks, stoppedBy, toneOf, usd, verdictOf } from "@/workflow-ui/lib/runGraph";

const MAP = "/root/steps/0";

describe("workflow graph completion", () => {
  it("uses the same complete status matrix for its header, held drawing and elapsed clock", () => {
    const ended = "2026-12-10T00:00:09.000Z";
    const terminal = new Set(["completed", "failed", "cancelled", "stopped", "escalated"]);
    const statuses = ["queued", "working", "paused", "input_required", ...terminal];
    for (const status of statuses) {
      for (const endedAt of [null, ended]) {
        for (const paused of [false, true]) {
          const finished = endedAt !== null || terminal.has(status);
          const graph = batchRunAt(BATCH_MID);
          graph.run = { ...graph.run, status, endedAt, paused };
          const marks = runMarks(graph, null);
          const held = Object.values(marks.status!).includes("held") || marks.items![MAP].some((item) => item.status === "held");
          const expectedHeader = finished ? status : paused && status === "working" ? "paused" : !paused && status === "paused" ? "working" : status;
          const expectedHeld = !finished && (paused || status === "input_required");
          const row = `${status}/${endedAt ?? "live"}/${paused}`;
          expect(isFinal(status, endedAt), `${row}: final`).toBe(finished);
          expect(headerStatus(status, graph.run), `${row}: header`).toBe(expectedHeader);
          expect(held, `${row}: held`).toBe(expectedHeld);
          expect(elapsedNow(graph, 10_000, 15_000), `${row}: elapsed`).toBe(finished ? graph.totals.elapsed_ms : graph.totals.elapsed_ms! + 5_000);
        }
      }
    }
  });
});

describe("item outcomes", () => {
  it("reads an item's outcome from its last route's branch, with its tone; a failed item is bad whatever it took", () => {
    const g = batchRunAt(BATCH_MID);
    const items = g.nodes[MAP].items!;
    const done = items.find((it) => it.status === "done")!;
    done.branches = { [`${MAP}/body/steps/2`]: "pass" };
    expect(itemOutcome(g, MAP, done)).toMatchObject({ outcome: "pass", tone: "good" });
    const failed = items.find((it) => it.status === "failed")!;
    failed.branches = { [`${MAP}/body/steps/2`]: "pass" };
    expect(itemOutcome(g, MAP, failed).tone).toBe("bad");
    expect([toneOf("human_review"), toneOf("approve"), toneOf("decline"), toneOf("maybe")]).toEqual(["warn", "good", "bad", undefined]);
  });
  it("draws a picked item's own path: its branch taken, the others not run", () => {
    const workflow = { v: 2, root: { node: "map", label: "each", itemsPath: "docs", as: "rows", body: { node: "chain", steps: [
      { node: "code", label: "score", code: "(s) => s" },
      { node: "route", label: "triage", valuePath: "x", branches: { pass: { body: { node: "code", label: "ok", code: "(s) => s" } }, fail: { body: { node: "code", label: "no", code: "(s) => s" } } } },
    ] } } };
    const graph = workflowGraph(workflow);
    const route = "/root/body/steps/1";
    const g: RunGraph = {
      run: { id: "r", agent: "a", revision: "1", status: "completed", paused: false, startedAt: "2026-10-30T00:00:00Z", endedAt: "2026-10-30T00:00:09Z" },
      workflow, graph, decisions: [], effects: [], totals: { cost_usd: 0, decisions: 0, effects: 0, elapsed_ms: 9000 },
      nodes: { "/root": { status: "done", items: [{ index: 0, status: "done", executionPath: "/root/items/0", branches: { [route]: "fail" } }, { index: 1, status: "done", executionPath: "/root/items/1", branches: { [route]: "pass" } }] } },
    };
    const m = runMarks(g, { path: "/root", item: 0 });
    expect(m.taken).toContain(`${route}/branches/fail/body`);
    expect(m.taken).not.toContain(`${route}/branches/pass/body`);
    expect(m.status![`${route}/branches/pass/body`]).toBe("not-run");
    expect(m.items!["/root"].map((x) => [x.outcome, x.tone])).toEqual([["fail", "bad"], ["pass", "good"]]);
  });
});

describe("runMarks", () => {
  it("holds a paused run's working nodes and items", () => {
    const m = runMarks(batchPausedRun(), null);
    expect(Object.values(m.status!)).not.toContain("working");
    expect(m.items![MAP].some((it) => it.status === "held")).toBe(true);
    expect(m.items![MAP].some((it) => it.status === "working")).toBe(false);
  });
  it("holds the begun map item of a cap-parked (input_required) run, as the server serves it, and pins a paused one; a running run's stays working", () => {
    for (const [status, paused] of [["input_required", false], ["paused", true]] as const) {
      const g = batchRunAt(BATCH_MID);
      g.run = { ...g.run, status, paused };
      const working = g.nodes[MAP].items!.find((it) => it.status === "working")!;
      for (const m of [runMarks(g, null), runMarks(g, { path: MAP, item: working.index })]) {
        expect(Object.values(m.status!), status).not.toContain("working");
        expect(m.items![MAP].some((it) => it.status === "working"), status).toBe(false);
        expect(m.items![MAP].find((it) => it.index === working.index)!.status, status).toBe("held");
      }
    }
    const going = runMarks(batchRunAt(BATCH_MID), null);
    expect(going.status![MAP]).toBe("working");
    expect(going.items![MAP].some((it) => it.status === "working")).toBe(true);
  });
  it("holds as soon as a pause is answered and lets go as soon as a resume is, whatever the run's status still says", () => {
    const asked = batchRunAt(BATCH_MID);
    asked.run = { ...asked.run, status: "working", paused: true };
    expect(runMarks(asked, null).items![MAP].some((it) => it.status === "held")).toBe(true);
    const resumed = batchRunAt(BATCH_MID);
    resumed.run = { ...resumed.run, status: "paused", paused: false };
    const m = runMarks(resumed, null);
    expect(m.status![MAP]).toBe("working");
    expect(m.items![MAP].some((it) => it.status === "held")).toBe(false);
  });
  it("holds a selected in-flight item's body too, not only the rest of the graph", () => {
    const g = batchPausedRun();
    const working = g.nodes[MAP].items!.find((it) => it.status === "working")!;
    const m = runMarks(g, { path: MAP, item: working.index });
    expect(Object.values(m.status!)).not.toContain("working");
  });
  it("marks the route's taken branch, item cells and a verdict outside a map", () => {
    const m = runMarks(kybRun(), null);
    expect(m.taken).toEqual(["/root/steps/3/branches/review/body"]);
    expect(m.status!["/root/steps/3/branches/approve/body"]).toBe("not-run");
    expect(m.verdict!["/root/steps/3"]).toBe("review (unsure)");
    expect(m.verdict!["/root/steps/2"]).toBe("dates_consistent no 0.62");
    expect(m.meta!["/root/steps/1/branches/0"]).toMatchObject({ provider: "parallel", web: true });
  });
  it("draws each map item in its state, and the body in one item's states when it is picked", () => {
    const g = batchRunAt(BATCH_MID);
    const m = runMarks(g, null);
    expect(m.items![MAP]).toHaveLength(20);
    expect(m.verdict![`${MAP}/body/steps/1`]).toBeUndefined();
    const picked = runMarks(g, { path: MAP, item: 5 });
    expect(picked.status![`${MAP}/body/steps/1`]).toBe("done");
    expect(picked.verdict![`${MAP}/body/steps/1`]).toBe("altered yes 0.86");
  });
});

describe("itemStates", () => {
  it("says where a working item is up to, and what a failed item never ran", () => {
    const g = batchRunAt(BATCH_MID);
    const working = g.nodes[MAP].items!.find((x) => x.status === "working")!;
    const s = itemStates(g, MAP, working.index);
    expect(Object.values(s).filter((x) => x === "working")).toHaveLength(1);
    const failed = itemStates(g, MAP, 3);
    expect(failed[`${MAP}/body/steps/0`]).toBe("failed");
    expect(failed[`${MAP}/body/steps/1`]).toBe("not-run");
  });
  it("reads a call the run cut as stopped, whether or not its end was logged; a later attempt in flight or done wins", () => {
    const workflow = { v: 2, root: { node: "map", label: "each", itemsPath: "docs", as: "rows", body: { node: "call", label: "ask", via: "tool", tool: "llm", args: {}, deadline_s: 60 } } };
    const call = (status: string, endedAt: string | null) => ({ node: "/root/body", executionPath: "/root/items/0/body", item: 0, tool: "llm", status, input: {}, output: null, error: null, startedAt: "2026-12-04T00:00:01Z", endedAt });
    const at = (status: string, ...effects: ReturnType<typeof call>[]) => itemStates({
      run: { id: "r", agent: "a", revision: "1", status, paused: false, startedAt: "2026-12-04T00:00:00Z", endedAt: status === "running" ? null : "2026-12-04T00:00:09Z" },
      workflow, graph: workflowGraph(workflow), decisions: [], effects, totals: { cost_usd: null, decisions: 0, effects: effects.length, elapsed_ms: 9000 },
      nodes: { "/root": { status: "failed", items: [{ index: 0, status: status === "running" ? "working" : "stopped", executionPath: "/root/items/0" }] } },
    }, "/root", 0)["/root/body"];
    expect(at("failed", call("stopped", "2026-12-04T00:00:02Z"))).toBe("stopped");
    expect(at("failed", call("stopped", null))).toBe("stopped");
    expect(at("running", call("stopped", "2026-12-04T00:00:02Z"), call("working", null))).toBe("working");
    expect(at("completed", call("stopped", "2026-12-04T00:00:02Z"), call("done", "2026-12-04T00:00:03Z"))).toBe("done");
  });
});

describe("the batch fixture", () => {
  it("is mid-flight: some done, some failed or in review, some working, some waiting", () => {
    const c = itemCounts(batchRunAt(BATCH_MID).nodes[MAP].items);
    expect(c.total).toBe(20);
    expect(c.done).toBeGreaterThan(4);
    expect(c.failed).toBe(2);
    expect(c.review).toBe(1);
    expect(c.working).toBeGreaterThan(0);
    expect(c.pending).toBeGreaterThan(0);
  });
  it("never shows an unknown cost as zero", () => {
    const g = batchRunAt(BATCH_MID);
    const unknown = g.decisions.find((d) => d.status === "cancelled")!;
    expect(unknown.cost_usd).toBeNull();
    expect(g.totals.cost_usd).toBeNull();
    expect(usd(null)).toBe("Unknown");
    expect(verdictOf(unknown)).toBe("interrupted");
  });
});

describe("itemLabel", () => {
  it("names an item by the server's label, else by what its first tool call was given", () => {
    const g = batchRunAt(BATCH_MID);
    expect(itemLabel(g, MAP, 0)).toBe("coi-bramblewood.pdf");
    for (const it of g.nodes[MAP].items!) delete it.label;
    expect(itemLabel(g, MAP, 0)).toBe("coi-bramblewood.pdf");
    expect(itemLabel(g, MAP, 19)).toBeUndefined();
  });
});

describe("what stopped a cut call", () => {
  const workflow = { v: 2, root: { node: "parallel", label: "both", branches: [
    { node: "call", label: "fetch", via: "tool", tool: "t", args: {}, out: "O", as: "a", deadline_s: 9 },
    { node: "call", label: "draw", via: "tool", tool: "t", args: {}, out: "O", as: "b", deadline_s: 9 },
  ] } };
  const graph = workflowGraph(workflow);
  const call = (node: string, status: string): Effect => ({ node, executionPath: node, item: null, tool: "t", status, input: {}, output: null, error: "The operation was aborted" });
  const run = (effects: Effect[]): RunGraph => ({ run: { id: "r", agent: "a", revision: "1", status: "failed", paused: false, startedAt: "2026-10-30T00:00:00Z", endedAt: "2026-10-30T00:00:09Z" },
    workflow, graph, decisions: [], effects, nodes: {}, totals: { cost_usd: 0, decisions: 0, effects: effects.length, elapsed_ms: 9000 } });
  it("names another node's failed call outside a map, and nothing when none failed or the call was not cut", () => {
    const [a, b] = graph.nodes.filter((n) => n.kind === "call").map((n) => n.path);
    const cut = call(a, "stopped");
    expect(stoppedBy(run([cut, call(b, "failed")]), cut)).toBe('"draw"');
    expect(stoppedBy(run([cut, call(b, "done")]), cut)).toBeUndefined();
    // A failure a map collected stopped nothing: a call cut later (a stop, say) keeps its own words.
    const collected = { v: 2, root: { node: "chain", steps: [
      { node: "map", label: "each", itemsPath: "docs", as: "rows", onItemFailure: "collect", body: { node: "call", label: "fetch", via: "tool", tool: "t", args: {}, out: "O", as: "a", deadline_s: 9 } },
    ] } };
    const cg = workflowGraph(collected);
    const body = "/root/steps/0/body";
    const item = (index: number, status: string): Effect => ({ ...call(body, status), executionPath: `/root/steps/0/items/${index}/body`, item: index });
    const stopped = item(0, "stopped");
    const c: RunGraph = { ...run([stopped, item(1, "failed")]), workflow: collected, graph: cg,
      nodes: { "/root/steps/0": { status: "stopped", items: [{ index: 0, status: "stopped", executionPath: "/root/steps/0/items/0" }, { index: 1, status: "failed", executionPath: "/root/steps/0/items/1" }] } } };
    expect(stoppedBy(c, stopped)).toBeUndefined();
    // Inside one item of that map, a parallel's failed branch stops its sibling before the map collects the item: that
    // failure is named.
    const both = { v: 2, root: { node: "chain", steps: [
      { node: "map", label: "each", itemsPath: "docs", as: "rows", onItemFailure: "collect", body: workflow.root },
    ] } };
    const bg = workflowGraph(both);
    const [fetch, draw] = bg.nodes.filter((n) => n.kind === "call").map((n) => n.path);
    const inItem = (node: string, index: number, status: string): Effect => ({ ...call(node, status), executionPath: node.replace("/body", `/items/${index}/body`), item: index });
    const cutFetch = inItem(fetch, 0, "stopped");
    const p: RunGraph = { ...run([cutFetch, inItem(draw, 1, "failed"), inItem(draw, 0, "failed")]), workflow: both, graph: bg,
      nodes: { "/root/steps/0": { status: "done", items: [{ index: 0, status: "failed", executionPath: "/root/steps/0/items/0" }, { index: 1, status: "failed", executionPath: "/root/steps/0/items/1" }] } } };
    expect(stoppedBy(p, cutFetch)).toBe('"draw" on item 1');
    // The same item index in another run of the map (an earlier turn of a loop around it) is another item: its failure
    // stopped nothing here.
    const turn = (x: Effect, n: number): Effect => ({ ...x, executionPath: x.executionPath.replace("/root/steps/0", `/root/turns/${n}/steps/0`) });
    const later = turn(cutFetch, 1);
    expect(stoppedBy({ ...p, effects: [later, turn(inItem(draw, 0, "failed"), 0)] }, later)).toBeUndefined();
    expect(stoppedBy({ ...p, effects: [later, turn(inItem(draw, 0, "failed"), 1)] }, later)).toBe('"draw" on item 1');
    const ok = call(a, "done");
    expect(stoppedBy(run([ok, call(b, "failed")]), ok)).toBeUndefined();
  });
});
