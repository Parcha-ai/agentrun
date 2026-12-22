import { workflowGraph } from "@dsl/graph";
import { describe, expect, it } from "vitest";
import { BATCH_MID, batchRunAt } from "@/demo/dwf/runs";
import { kybWorkflow } from "@/demo/dwf/workflows";
import { type RunGraph, runMarks } from "@/workflow-ui/lib/runGraph";
import { drawWorkflowGraph, hitOf } from "@/workflow-ui/lib/wfGraph";
import { nodeMeta } from "@/workflow-ui/lib/workflowDoc";

const svg = () => document.createElementNS("http://www.w3.org/2000/svg", "svg") as SVGSVGElement;

describe("drawWorkflowGraph", () => {
  it("draws a card per node with its path, and a decision's provider chip and badges", () => {
    const g = workflowGraph(kybWorkflow);
    const s = svg();
    const meta = Object.fromEntries(g.nodes.map((n) => [n.path, nodeMeta(kybWorkflow, n.path)]));
    const size = drawWorkflowGraph(s, g, { meta });
    expect(size.w).toBeGreaterThan(0);
    const reg = s.querySelector('g[data-path="/root/steps/1/branches/0"]')!;
    expect(reg.getAttribute("class")).toContain("who-parallel");
    expect([...reg.querySelectorAll(".chip")].map((t) => t.textContent)).toEqual(["parallel"]);
    expect([...reg.querySelectorAll(".badge")].map((t) => t.textContent)).toEqual(["WEB"]);
    expect([...s.querySelectorAll('g[data-path="/root/steps/1/branches/1"] .badge')].map((t) => t.textContent)).toEqual(["IMG"]);
  });
  it("draws a loop's frame from one side of its card round to the other, never behind it: a state's tint shows what is behind", () => {
    const s = svg();
    drawWorkflowGraph(s, { nodes: [{ path: "/root", kind: "loop", label: "again" }, { path: "/root/body", kind: "code", label: "tick" }] });
    const box = s.querySelector('g[data-path="/root"] > .box')!;
    const at = (name: string) => Number(box.getAttribute(name));
    const [left, right, middle] = [at("x"), at("x") + at("width"), at("y") + at("height") / 2];
    const line = s.querySelector('g[data-path="/root"] > .frame')!.getAttribute("d")!;
    const [, x0, y0, xEnd, , , y1, x1] = /^M (\S+) (\S+) H (\S+) V (\S+) H (\S+) V (\S+) H (\S+)$/.exec(line)!.map(Number);
    expect([x0, y0, y1, x1]).toEqual([right, middle, middle, left]);
    expect(xEnd).toBeGreaterThan(right);
  });
  it("draws a map's items as cells a click names, each in its state", () => {
    const run = batchRunAt(BATCH_MID);
    const s = svg();
    drawWorkflowGraph(s, run.graph, runMarks(run, null));
    const cells = s.querySelectorAll(".rcell .cell");
    expect(cells).toHaveLength(20);
    expect(s.querySelectorAll(".rcell.failed")).toHaveLength(2);
    expect(s.querySelectorAll(".rcell.failed.tone-bad")).toHaveLength(2);
    expect(s.querySelectorAll(".rcell.review")).toHaveLength(1);
    expect(s.querySelector('.rcell[data-item="0"] .cell-name')?.textContent).toBeTruthy();
    expect(hitOf(cells[7])).toEqual({ path: "/root/steps/0", item: 7 });
    expect(hitOf(s.querySelector('g[data-path="/root/steps/1"] .box'))).toEqual({ path: "/root/steps/1", item: null });
  });
  it("names a cell by a file's name, and by the head of a label that is text, slashes in it or not", () => {
    const run = batchRunAt(BATCH_MID);
    const map = run.graph.nodes.find((n) => n.kind === "map")!.path;
    const items = run.nodes[map].items!;
    items[0].label = "The legacy /events endpoint has been removed. Send event queries to /v2/events instead.";
    items[1].label = "invoices/2026/acme-march.pdf";
    items[2].label = "https://example.com/pricing";
    items[3].label = "Requests now require the X-Workspace header.";
    const s = svg();
    drawWorkflowGraph(s, run.graph, runMarks(run, null));
    const name = (i: number) => s.querySelector(`.rcell[data-item="${i}"] .cell-name`)?.textContent ?? "";
    expect(name(0)).toMatch(/^The legacy/);
    expect(name(1)).toBe("acme-march");
    expect(name(2)).toBe("pricing");
    expect(name(3)).toMatch(/^Requests now/);
    expect(s.querySelector('.rcell[data-item="0"] title')?.textContent).toContain(items[0].label);
  });
  it("names a cell's outcome by the item's route branch, in its tone, with the probability behind it", () => {
    const run = batchRunAt(BATCH_MID);
    const map = run.graph.nodes.find((n) => n.kind === "map")!.path;
    const route = run.graph.nodes.find((n) => n.path.startsWith(`${map}/body`) && n.kind !== "chain")!.path;
    const done = run.nodes[map].items!.find((it) => it.status === "done")!;
    done.branches = { [route]: "reject" };
    const s = svg();
    drawWorkflowGraph(s, run.graph, runMarks(run, null));
    const cell = s.querySelector(`.rcell[data-item="${done.index}"]`)!;
    expect(cell.getAttribute("class")).toContain("tone-bad");
    expect(cell.querySelector(".cell-out")?.textContent).toBe("reject");
  });
  it("says a judged item's answer beside its probability: a no at P(yes) 0.08 reads \"no 0.92\", never a bare 0.92", () => {
    const workflow = { v: 2, schemas: { V: { type: "object", properties: { valid: { type: "boolean", description: "Valid?" } } } },
      root: { node: "map", label: "each", itemsPath: "docs", as: "rows", body: { node: "judge", label: "check", state: { text: "{item}" }, out: "V", as: "v" } } };
    const graph = workflowGraph(workflow);
    const judged = (item: number, noul: number) => ({ id: `d${item}`, node: "/root/body", executionPath: `/root/items/${item}/body`, item, kind: "judge", provider: "jev", model: null, status: "answered" as const,
      questions: { valid: { type: "noul" as const, instructions: "Valid?" } }, answers: { valid: { type: "noul" as const, noul } }, rule: { kind: "judge" as const }, action: null, cost_usd: 0, latency_ms: 10 });
    const run: RunGraph = {
      run: { id: "r", agent: "a", revision: "1", status: "completed", paused: false, startedAt: "2026-10-30T00:00:00Z", endedAt: "2026-10-30T00:00:09Z" },
      workflow, graph, decisions: [judged(0, 0.08), judged(1, 0.97)], effects: [], totals: { cost_usd: 0, decisions: 2, effects: 0, elapsed_ms: 9000 },
      nodes: { "/root": { status: "done", items: [{ index: 0, status: "done", executionPath: "/root/items/0", label: "a.pdf" }, { index: 1, status: "done", executionPath: "/root/items/1", label: "b.pdf" }] } },
    };
    const s = svg();
    drawWorkflowGraph(s, run.graph, runMarks(run, null));
    const p = (i: number) => s.querySelector(`.rcell[data-item="${i}"] .cell-p`)?.textContent;
    expect([p(0), p(1)]).toEqual(["no 0.92", "yes 0.97"]);
    // A choice reads the probability of the option taken, as the drawer does, never its confidence (0.50 for 0.75 of two).
    run.decisions = [{ ...judged(0, 0), questions: { kind: { type: "choice", instructions: "Which?", criteria: { first: null, second: null } } },
      answers: { kind: { type: "choice", choice: "first", probabilities: { first: 0.75, second: 0.25 }, confidence: 0.5 } } }];
    const t = svg();
    drawWorkflowGraph(t, run.graph, runMarks(run, null));
    expect(t.querySelector('.rcell[data-item="0"] .cell-p')?.textContent).toBe("first 0.75");
  });
  it("puts data in text nodes only", () => {
    const w = { v: 2, root: { node: "code", label: '<img src=x onerror="alert(1)">', code: "(s) => s" } };
    const s = svg();
    drawWorkflowGraph(s, workflowGraph(w));
    expect(s.querySelector("img")).toBeNull();
    expect(s.textContent).toContain("<img");
  });
});

// A workflow run's model node names the model it ran on, and its tier when it named one, on its card's kind line
// (runMarks reads the run's nodes[path].model and .tier); a call node does not.
describe("drawWorkflowGraph, a run's model nodes and their models", () => {
  it("a model node's card reads its kind, tier and model; one of no tier its kind and model; a call node as before", async () => {
    const { runMarks } = await import("@/workflow-ui/lib/runGraph");
    const flow = { v: 2, name: "t", root: { node: "chain", steps: [
      { node: "extract", label: "quick look", tier: "fast", instructions: "Look.", out: "Out", as: "a" },
      { node: "extract", label: "final answer", instructions: "Answer.", out: "Out", as: "b" },
      { node: "call", label: "fetch the page", via: "tool", tool: "web_fetch", args: {}, out: "Out", as: "c" },
    ] } };
    const graph = workflowGraph(flow);
    const run = {
      run: { id: "r", agent: "a", revision: "1", status: "completed", paused: false, startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-01T00:00:02Z" },
      workflow: flow, graph, decisions: [], effects: [], totals: { cost_usd: null, decisions: 0, effects: 0, elapsed_ms: 2000 },
      nodes: { "/root": { status: "done" }, "/root/steps/0": { status: "done", model: "gpt-6-luna", tier: "fast" }, "/root/steps/1": { status: "done", model: "gpt-6-1-sol" }, "/root/steps/2": { status: "done" } },
    } as never;
    const s = svg();
    drawWorkflowGraph(s, graph, runMarks(run, null));
    const kind = (p: string) => s.querySelector(`g[data-path="${p}"] .kind`)?.textContent;
    expect(kind("/root/steps/0")).toBe("extract · fast · gpt-6-luna");
    expect(kind("/root/steps/1")).toBe("extract · gpt-6-1-sol");
    expect(kind("/root/steps/2")).toBe("call · web_fetch");
    expect(s.querySelector('g[data-path="/root/steps/0"] title')?.textContent).toContain("ran on gpt-6-luna (the fast tier)");
  });
});

// A decision card names the model it ran on; its hover names the same one, not the workflow's declared model.
describe("drawWorkflowGraph, a decision's hover", () => {
  it("names the model the run used, the same as its card, and the declared one when nothing ran", () => {
    const flow = { v: 2, name: "t", root: { node: "chain", steps: [{ node: "extract", label: "pick", instructions: "Pick.", out: "Out", as: "a" }] } };
    const graph = workflowGraph(flow);
    const meta = { "/root/steps/0": { decision: true, provider: "openrouter", model: "declared-model" } } as never;
    const hover = (ran?: Record<string, { model: string; tier?: string }>) => {
      const s = svg();
      drawWorkflowGraph(s, graph, { meta, ran } as never);
      return s.querySelector('g[data-path="/root/steps/0"] title')?.textContent;
    };
    expect(hover({ "/root/steps/0": { model: "actual-model-7b" } })).toContain("openrouter actual-model-7b");
    expect(hover({ "/root/steps/0": { model: "actual-model-7b" } })).not.toContain("declared-model");
    expect(hover()).toContain("openrouter declared-model");
  });
});

// The count a page prints beside a graph is the boxes the drawing shows: on a workflow with a fan, frames and nesting too.
describe("drawnNodeCount", () => {
  it("counts the boxes the drawing shows, not the root chain the steps sit on", async () => {
    const { drawnNodeCount, nodesWord } = await import("@/workflow-ui/lib/wfGraph");
    const g = workflowGraph(kybWorkflow);
    const s = svg();
    drawWorkflowGraph(s, g);
    expect(drawnNodeCount(g)).toBe(s.querySelectorAll("g[data-path]:not(.chain)").length);
    expect(drawnNodeCount(g)).toBeLessThan(g.nodes.length);
    expect([nodesWord(1), nodesWord(4), nodesWord(0)]).toEqual(["1 node", "4 nodes", "0 nodes"]);
  });
});

// A learned workflow's MCP call node (tl-jobs' learned MCP nodes): an ordinary call node, `via: "tool"`, whose tool is an
// MCP server's (`mcp:<server>/<tool>`). Its card reads "<tool> on <server>" with an MCP mark, never the raw key; any
// other call node reads as it did.
describe("drawWorkflowGraph, an MCP call node", () => {
  const flow = {
    v: 2, name: "file-bugs", schemas: { In: { type: "object" }, Out: { type: "object" } }, input: { schemaId: "In" }, output: { schemaId: "Out", path: "issue" },
    root: { node: "chain", steps: [
      { node: "call", label: "file the bug", via: "tool", tool: "mcp:linear/create_issue", args: {}, out: "Out", as: "issue" },
      { node: "call", label: "fetch the page", via: "tool", tool: "web_fetch", args: {}, out: "Out", as: "page" },
    ] },
  };
  const drawn = () => {
    const g = workflowGraph(flow);
    const s = svg();
    drawWorkflowGraph(s, g, { meta: Object.fromEntries(g.nodes.map((n) => [n.path, nodeMeta(flow, n.path)])) });
    return { mcp: s.querySelector('g[data-path="/root/steps/0"]')!, web: s.querySelector('g[data-path="/root/steps/1"]')!, all: s };
  };
  it("reads as <tool> on <server>, with an MCP badge and its hover naming both, and never the raw mcp: key", () => {
    const { mcp, all } = drawn();
    expect(mcp.querySelector(".kind")?.textContent).toBe("call · create_issue on linear");
    expect([...mcp.querySelectorAll(".badge")].map((t) => t.textContent)).toEqual(["MCP"]);
    expect(mcp.querySelector("title")?.textContent).toContain("create_issue on linear, an MCP server's tool");
    expect(all.textContent).not.toContain("mcp:linear/create_issue");
  });
  it("another call node reads as before: its tool as named, no badge", () => {
    const { web } = drawn();
    expect(web.querySelector(".kind")?.textContent).toBe("call · web_fetch");
    expect(web.querySelectorAll(".badge")).toHaveLength(0);
  });
});
