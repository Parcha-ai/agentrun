import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { workflowGraph } from "@dsl/graph";
import { NodeDrawer, ToolCard } from "@/workflow-ui/components/NodeDrawer";
import type { Decision, Effect, RunGraph, Selection } from "@/workflow-ui/lib/runGraph";

const effect = (over: Partial<Effect>): Effect => ({ node: "/root", executionPath: "/root", item: null, tool: "check", status: "done", input: {}, output: null, startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-01T00:00:01Z", ...over });
/** These views draw no run file: a read is a failure of the test. */
const unread = async (ref: string): Promise<Blob> => { throw new Error(`read ${ref}`); };
const html = (e: Effect) => renderToStaticMarkup(<ToolCard e={e} readFile={unread} zoom={() => {}} />);

describe("ToolCard", () => {
  it("shows a finished call's false, 0 or empty answer as its output, never as running", () => {
    for (const output of [false, 0, ""]) {
      const h = html(effect({ output }));
      expect(h).toContain("Output");
      expect(h).not.toContain("Running");
    }
  });
  it("shows a call's warning in its answer (an llm call whose model wrote no text) above its output", () => {
    const h = html(effect({ tool: "llm", output: { text: "", model: "faux/m", usage: null, cost_usd: null, warning: "The model wrote no text (it stopped: length)." } }));
    expect(h).toContain("The model wrote no text (it stopped: length).");
    expect(h).toContain("text-warning-text");
    expect(html(effect({ tool: "llm", output: { text: "A report.", model: "faux/m", usage: null, cost_usd: null } }))).not.toContain("text-warning-text");
  });
  it("says a finished call with no output finished, and a call in flight is running", () => {
    expect(html(effect({ output: null }))).toContain("Finished with no output.");
    expect(html(effect({ output: null, status: "working", endedAt: null }))).toContain("Running");
  });
  it("shows a cut call's words muted as why it stopped, and keeps a failed call's words destructive", () => {
    const cut = html(effect({ status: "stopped", output: null, error: 'call node "ask": llm failed: the provider refused the request' }));
    expect(cut).toContain("Stopped: call node");
    expect(cut).not.toContain("text-destructive-text");
    // A cut code node: serve writes its receipt as the output and only the word "stopped" as the error (packages/serve/src/runner/code-wasm.ts).
    const receipt = { engine: "quickjs-wasm", vm_ms: 0, run_ms: 0, in_bytes: 12, out_bytes: 0 };
    for (const output of [receipt, null]) {
      const bare = html(effect({ tool: "code", status: "stopped", output, error: "stopped" }));
      expect(bare).toContain("Stopped before it answered.");
      expect(bare).not.toContain("text-destructive-text");
    }
    expect(html(effect({ status: "failed", output: null, error: "boom" }))).toContain("text-destructive-text");
  });
});

describe("NodeDrawer, a map item", () => {
  it("says a cut call stopped when a sibling item failed, naming that item, never the abort's bare words", () => {
    const workflow = { v: 2, name: "t", root: { node: "map", label: "each", itemsPath: "docs", as: "rows", body: { node: "call", label: "pages", via: "tool", tool: "pdf_pages", args: { path: "{item}" }, out: "P", as: "p", deadline_s: 60 } } };
    const graph = workflowGraph(workflow);
    const call = (item: number, status: string, error: string) => effect({ node: "/root/body", executionPath: `/root/items/${item}/body`, item, tool: "pdf_pages", status, input: { path: `inputs/${item}.pdf` }, error });
    const g: RunGraph = {
      run: { id: "r", agent: "a", revision: "1", status: "failed", paused: false, startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-01T00:00:02Z" },
      workflow, graph, decisions: [], effects: [call(0, "stopped", "The operation was aborted"), call(2, "failed", "pdf_pages: no file inputs/no-such-file.pdf")],
      totals: { cost_usd: 0, decisions: 0, effects: 2, elapsed_ms: 2000 },
      nodes: { "/root": { status: "failed", items: [{ index: 0, status: "stopped", executionPath: "/root/items/0", label: "a.pdf" }, { index: 1, status: "not_run", executionPath: "/root/items/1" }, { index: 2, status: "failed", executionPath: "/root/items/2", label: "no-such-file.pdf" }] } },
    };
    const h = renderToStaticMarkup(<NodeDrawer data={g} selected={{ path: "/root", item: 0 }} onSelect={() => {}} onClose={() => {}} readFile={unread} />);
    expect(h).toContain("Stopped when item 3 (no-such-file.pdf) failed.");
    expect(h).not.toContain("The operation was aborted");
  });
  it("shows a judged route's answer inside the item, though a route holds other nodes", () => {
    const workflow = { v: 2, name: "t", root: { node: "map", label: "each", itemsPath: "docs", as: "rows", body: { node: "route", label: "triage", provider: "jev", state: {}, instructions: "Which?",
      branches: { ok: { criteria: "fine", body: { node: "code", label: "a", code: "(s) => s" } }, no: { criteria: "not", body: { node: "code", label: "b", code: "(s) => s" } } } } } };
    const graph = workflowGraph(workflow);
    const d: Decision = { id: "d1", node: "/root/body", executionPath: "/root/items/0/body", item: 0, kind: "route", provider: "jev", model: "jev-1", status: "answered",
      questions: { branch: { type: "choice", instructions: "Which branch fits?", criteria: { ok: "fine", no: "not" } } },
      answers: { branch: { type: "choice", choice: "no", probabilities: { ok: 0.2, no: 0.8 }, confidence: 0.8 } },
      rule: { kind: "route", branches: ["ok", "no"], unsure: null }, action: { taken: "no" }, cost_usd: 0.0001, latency_ms: 300 };
    const g: RunGraph = {
      run: { id: "r", agent: "a", revision: "1", status: "completed", paused: false, startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-01T00:00:02Z" },
      workflow, graph, decisions: [d], effects: [], totals: { cost_usd: 0.0001, decisions: 1, effects: 0, elapsed_ms: 2000 },
      nodes: { "/root": { status: "done", items: [{ index: 0, status: "done", executionPath: "/root/items/0" }] } },
    };
    const h = renderToStaticMarkup(<NodeDrawer data={g} selected={{ path: "/root", item: 0 }} onSelect={() => {}} onClose={() => {}} readFile={unread} />);
    expect(h).toContain("Which branch fits?");
    expect(h).toContain("Took &quot;no&quot;");
  });
});

// A run held with work begun (paused, or parked at its cap: input_required, which the server serves with `paused`
// false) still serves its begun nodes and items as working, with nothing in flight. The drawer draws them held, as the
// graph does (runGraph isHeld, runMarks).
describe("NodeDrawer, a held run's begun work", () => {
  const workflow = { v: 2, name: "t", root: { node: "map", label: "each", itemsPath: "docs", as: "rows", body: { node: "route", label: "triage", provider: "jev", state: {}, instructions: "Which?",
    branches: { ok: { criteria: "fine", body: { node: "code", label: "a", code: "(s) => s" } }, no: { criteria: "not", body: { node: "code", label: "b", code: "(s) => s" } } } } } };
  const graph = workflowGraph(workflow);
  /** The map and its first item begun, its route asked and not answered yet. */
  const runOf = (status: string, paused: boolean): RunGraph => ({
    run: { id: "r", agent: "a", revision: "1", status, paused, startedAt: "2026-11-01T00:00:00Z", endedAt: null },
    workflow, graph, decisions: [], effects: [], totals: { cost_usd: 0, decisions: 0, effects: 0, elapsed_ms: 1000 },
    nodes: { "/root": { status: "working", items: [{ index: 0, status: "working", executionPath: "/root/items/0" }] }, "/root/body": { status: "working" } },
  });
  const drawn = (g: RunGraph, selected: NonNullable<Selection>) => renderToStaticMarkup(<NodeDrawer data={g} selected={selected} onSelect={() => {}} onClose={() => {}} readFile={unread} />);
  const HELD = "Held: the run is paused or at its cap. A call already in flight still finishes; nothing new starts until it resumes.";
  for (const [why, g] of [["parked at its cap", runOf("input_required", false)], ["paused", runOf("working", true)]] as const) {
    it(`draws a run ${why}: its begun item, its map and its asked node held, never working, in flight or asking`, () => {
      const item = drawn(g, { path: "/root", item: 0 });
      expect(item).toContain(">held<");
      expect(item).not.toContain(">working<");
      expect(item).not.toContain("In flight");
      expect(item).toContain(HELD);
      const map = drawn(g, { path: "/root", item: null });
      expect(map).toContain(">held<");
      expect(map).toContain(">Held<");
      expect(map).not.toMatch(/>working<|>Working</);
      const asked = drawn(g, { path: "/root/body", item: null });
      expect(asked).toContain(">held<");
      expect(asked).not.toContain("Asking now");
      expect(asked).toContain(HELD);
    });
  }
  it("draws a running run's begun item working and in flight, its asked node asking", () => {
    const g = runOf("working", false);
    const item = drawn(g, { path: "/root", item: 0 });
    expect(item).toContain(">working<");
    expect(item).toContain("In flight");
    expect(drawn(g, { path: "/root", item: null })).toContain(">Working<");
    expect(drawn(g, { path: "/root/body", item: null })).toContain("Asking now");
    for (const h of [item, drawn(g, { path: "/root/body", item: null })]) expect(h).not.toContain(HELD);
  });
});

// A run's model node, in its details: its header names its tier and the model it ran on, as its card does.
describe("NodeDrawer, a model node's model", () => {
  it("its header reads its kind, tier and model; one of no tier its kind and model", () => {
    const workflow = { v: 2, name: "t", root: { node: "chain", steps: [
      { node: "extract", label: "quick look", tier: "fast", instructions: "Look.", out: "Out", as: "a" },
      { node: "extract", label: "final answer", instructions: "Answer.", out: "Out", as: "b" },
    ] } };
    const graph = workflowGraph(workflow);
    const g: RunGraph = {
      run: { id: "r", agent: "a", revision: "1", status: "completed", paused: false, startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-01T00:00:02Z" },
      workflow, graph, decisions: [], effects: [], totals: { cost_usd: null, decisions: 0, effects: 0, elapsed_ms: 2000 },
      nodes: { "/root": { status: "done" }, "/root/steps/0": { status: "done", model: "gpt-6-luna", tier: "fast" }, "/root/steps/1": { status: "done", model: "gpt-6-1-sol" } },
    };
    const header = (path: string) => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(<NodeDrawer data={g} selected={{ path, item: null }} onSelect={() => {}} onClose={() => {}} readFile={unread} />);
      return host.querySelector("header p")?.textContent;
    };
    expect(header("/root/steps/0")).toBe("extract · fast · gpt-6-luna");
    expect(header("/root/steps/1")).toBe("extract · gpt-6-1-sol");
  });
});

// An MCP server's tool in a call node (`tool: "mcp:<server>/<tool>"`): the drawer's header and its tool call card read
// "<tool> on <server>" with an MCP mark, as the graph's card does, never the raw key; any other tool reads as before.
describe("NodeDrawer, an MCP call node", () => {
  const workflow = { v: 2, name: "t", root: { node: "call", label: "file the bug", via: "tool", tool: "mcp:linear/create_issue", args: {}, out: "Out", as: "issue" } };
  const graph = workflowGraph(workflow);
  const run = (tool: string): RunGraph => ({
    run: { id: "r", agent: "a", revision: "1", status: "completed", paused: false, startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-01T00:00:02Z" },
    workflow: tool === "web_fetch" ? { ...workflow, root: { ...workflow.root, tool } } : workflow, graph, decisions: [], effects: [effect({ node: "/root", tool, output: { id: "ISS-1" } })],
    totals: { cost_usd: null, decisions: 0, effects: 1, elapsed_ms: 2000 }, nodes: { "/root": { status: "done" } },
  });
  const drawer = (tool: string) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(<NodeDrawer data={run(tool)} selected={{ path: "/root", item: null }} onSelect={() => {}} onClose={() => {}} readFile={unread} />);
    return host;
  };
  it("its header and its tool call read <tool> on <server>, each with an MCP mark, never the raw mcp: key", () => {
    const h = drawer("mcp:linear/create_issue");
    expect(h.querySelector("header p")?.textContent).toContain("call · create_issue on linear");
    expect([...h.querySelectorAll("[data-mcp]")].map((x) => x.textContent)).toEqual(["MCP", "MCP"]);
    const card = h.querySelector("section header")!;
    expect(card.textContent).toContain("create_issue on linear");
    // The raw key stays where the node's JSON is shown as written (its Definition), and nowhere a person reads it as a name.
    for (const named of [h.querySelector("header")!, card]) expect(named.textContent).not.toContain("mcp:linear/create_issue");
    expect(card.querySelector("[title]")?.getAttribute("title")).toBe("mcp:linear/create_issue");
  });
  it("another tool reads as before: its name, no MCP mark", () => {
    const h = drawer("web_fetch");
    expect(h.querySelector("header p")?.textContent).toContain("call · web_fetch");
    expect(h.querySelector("section header")?.textContent).toContain("web_fetch");
    expect(h.querySelectorAll("[data-mcp]")).toHaveLength(0);
  });
});
