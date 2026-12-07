import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { decisionIn, elapsed, InFlight, inFlightWords } from "./InFlight";
import { LiveRun } from "./LiveRun";
import type { Run, TimelinePage } from "@/lib/v2";
import type { RunGraph } from "@/workflow-ui/lib/runGraph";
import deciding from "@/fixtures/run.deciding.json";
import decidingPage from "@/fixtures/run.deciding.timeline.json";
import decidingGraph from "@/fixtures/run.deciding.graph.json";

// What a live run waits on: each model request sent and not answered and each tool call not returned, from the
// timeline page's `in_flight`, with how long, under the run's header, while it is live.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const SENT = "2026-11-23T22:48:36.000Z";
const model = { kind: "model" as const, name: "inkling-2-mini", started_at: SENT, input_tokens_max: 17355 };
const fetching = { kind: "tool" as const, name: "web_fetch", started_at: "2026-11-23T22:50:08.000Z", tool_use_id: "call_1" };

describe("InFlight", () => {
  it("says each as a clock reads how long it has waited", () => {
    const at = Date.parse(SENT);
    expect(elapsed(SENT, at + 7_000)).toBe("0:07");
    expect(elapsed(SENT, at + 133_000)).toBe("2:13");
    expect(elapsed(SENT, at + 3_849_000)).toBe("1:04:09");
    expect(elapsed(null, at)).toBeNull();
    expect(inFlightWords(model)).toBe("inkling-2-mini thinking");
    expect(inFlightWords({ ...model, name: "gpt-6-luna", for_tool: "web_search" })).toBe("gpt-6-luna thinking for web_search");
    expect(inFlightWords(fetching)).toBe("web_fetch");
  });
  it("lists a model request and a tool call with their times, and nothing when nothing waits", () => {
    const h = renderToStaticMarkup(createElement(InFlight, { items: [model, fetching], now: Date.parse(SENT) + 133_000 }));
    expect(h).toContain("Waiting on");
    expect(h).toContain("inkling-2-mini thinking");
    expect(h).toContain("· 2:13");
    expect(h).toContain("web_fetch");
    expect(h).toContain("· 0:41");
    expect(h).toContain("up to 17,355 tokens of input");
    expect(renderToStaticMarkup(createElement(InFlight, { items: [] }))).toBe("");
  });
});

describe("LiveRun, what the run waits on", () => {
  it("shows the page's in-flight requests under the header while the run works, and none once it ends", async () => {
    const run = (status: Run["status"]): Run => ({ sha: null, updated_at: "2026-11-04T00:00:00Z", poll_after_ms: status === "working" ? 1000 : 0, place: { mode: "runner" },
      run_id: "r1", agent_id: "calc", agent_version: 1, revision: "rv1", kind: "agentic", status, state: status === "working" ? "working" : "idle", title: "Research Parcha",
      created_at: "2026-11-23T22:48:00Z", ended_at: status === "working" ? null : "2026-11-23T22:53:00Z", result: null, error: null, cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, archived_at: null } as Run);
    let ended = false;
    const page = (): TimelinePage => ({ cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, run_id: "r1", status: ended ? "completed" : "working", state: ended ? "idle" : "working", rows: [], drop: [], reset: true, unchanged: false, final: ended, has_more: false, next_after: ended ? 2 : 1, in_flight: ended ? [] : [model] } as TimelinePage);
    const v2 = { getRun: async () => run(ended ? "completed" : "working"), listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }), getTimeline: async () => page(), listRevisions: async () => ({ revisions: [], next_cursor: null }) };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })));
    const strip = () => host.querySelector("[data-in-flight]");
    for (let i = 0; i < 80 && !strip(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(strip()?.textContent).toContain("inkling-2-mini thinking");
    expect(strip()!.compareDocumentPosition(host.querySelector('[role="tablist"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    ended = true;
    for (let i = 0; i < 200 && strip(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(strip()).toBeNull();
  });
});

// A workflow run's decision in flight, as serve sends it (fixtures/run.deciding.*, recorded with the second item's
// decision held): booked under its receipt's id, a sha256, it is named `decision` at the execution path the run asks it
// at, and the header names it by that path's node in the run's graph, never by the id.
const HASH = /[0-9a-f]{64}/;
const graph = decidingGraph.body as unknown as RunGraph;

describe("a workflow decision in flight", () => {
  it("is named by its node's label and its map item in the run's graph, and in neutral words without them", () => {
    const [held] = decidingPage.body.in_flight as NonNullable<TimelinePage["in_flight"]>;
    expect(held.execution_path).toBe("/root/steps/0/items/1/body");
    expect(inFlightWords(held, decisionIn(graph))).toBe("check deciding item 2");
    // No graph yet, a path the graph does not hold, or a withheld graph: what it is, in words, and no id.
    expect(inFlightWords(held)).toBe("a decision");
    expect(inFlightWords({ ...held, execution_path: "/root/steps/9" }, decisionIn(graph))).toBe("a decision");
    expect(inFlightWords(held, decisionIn({ ...graph, graph: { nodes: [], edges: [], withheld: true } } as unknown as RunGraph))).toBe("a decision");
    expect(inFlightWords({ kind: "model", name: "decision", started_at: SENT })).toBe("a decision");
    // A path outside any map (the run's second step here): its node's label alone.
    expect(inFlightWords({ ...held, execution_path: "/root/steps/1" }, decisionIn(graph))).toBe("result deciding");
  });
  it("leaves the strip in the render whose graph reads its place done, while the page that lists it is a read older", () => {
    // The page and the graph are two reads on their own clocks: the graph can show an answer the page has not caught up to.
    const [held] = decidingPage.body.in_flight as NonNullable<TimelinePage["in_flight"]>;
    const atResult = { ...held, execution_path: "/root/steps/1" };
    const each = graph.nodes["/root/steps/0"]!;
    const itemDone = { ...graph, nodes: { ...graph.nodes, "/root/steps/1": { status: "working" as const }, "/root/steps/0": { ...each, items: each.items!.map((it) => (it.index === 1 ? { ...it, status: "done" as const } : it)) } } };
    const resultDone = { ...itemDone, nodes: { ...itemDone.nodes, "/root/steps/1": { status: "done" as const } } };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const strip = () => host.querySelector("[data-in-flight]")?.textContent ?? null;
    const show = (g: RunGraph) => act(() => root!.render(createElement(InFlight, { items: [model, held, atResult], decisionAt: decisionIn(g), now: Date.parse(SENT) })));
    show({ ...itemDone, nodes: { ...itemDone.nodes, "/root/steps/0": each } });
    expect(strip()).toContain("check deciding item 2");
    expect(strip()).toContain("result deciding");
    // The map item's cell reads done: its decision leaves in that same render, the node still working stays.
    show(itemDone);
    expect(strip()).not.toContain("check deciding");
    expect(strip()).toContain("result deciding");
    expect(strip()).toContain("inkling-2-mini thinking");
    // A done cell holds only the paths under its own: item 2 done says nothing of an item 11.
    expect(decisionIn(itemDone)!("/root/steps/0/items/10/body")?.done).toBeUndefined();
    // A node outside any map reads done: its decision leaves too; a model request named by no place stays.
    show(resultDone);
    expect(strip()).not.toContain("deciding");
    expect(strip()).toContain("inkling-2-mini thinking");
    // Nothing left: no strip.
    act(() => root!.render(createElement(InFlight, { items: [held, atResult], decisionAt: decisionIn(resultDone), now: Date.parse(SENT) })));
    expect(strip()).toBeNull();
    // A graph whose node states are withheld says nothing of them: what the page lists stays.
    act(() => root!.render(createElement(InFlight, { items: [held], decisionAt: decisionIn({ ...resultDone, nodes: "[redacted]" } as unknown as RunGraph), now: Date.parse(SENT) })));
    expect(strip()).toContain("check deciding item 2");
  });
  it("shows in the live run's header as its node's label, never a sha256", async () => {
    const v2 = {
      getRun: async () => deciding.body as unknown as Run,
      listFiles: async () => ({ run_id: deciding.body.run_id, files: [], complete: true, truncated: false }),
      getTimeline: async () => decidingPage.body as unknown as TimelinePage,
      getRunGraph: async () => graph,
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: deciding.body.run_id, caps: null, agentName: () => "judged" })));
    const said = () => host.querySelector("[data-in-flight]")?.textContent ?? "";
    for (let i = 0; i < 80 && !said().includes("check"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(said()).toContain("check deciding item 2");
    expect(said()).not.toMatch(HASH);
  });
});
