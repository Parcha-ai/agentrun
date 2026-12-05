import { act, createElement, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workflowGraph } from "@dsl/graph";
import { NodeDrawer, VerdictCard } from "@/workflow-ui/components/NodeDrawer";
import type { ReadRunFile } from "@/workflow-ui/client";
import type { Decision, Effect, RunGraph } from "@/workflow-ui/lib/runGraph";

// A run file's image (a page a decision saw, one a tool rendered) is read through the host's client as a Blob and drawn
// from an object URL the view makes and revokes: never the server's URL in an <img src>, since each console reaches its
// server its own way (a cookie, a bearer and a workspace, another API).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
let made: string[];
let revoked: string[];
beforeEach(() => {
  made = [];
  revoked = [];
  // jsdom has no object URLs: each Blob gets the next "blob:<n>", and a revoke is noted.
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => { made.push(`blob:${made.length + 1}`); return made.at(-1)!; });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => { revoked.push(url); });
});
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const PAGE = "pages/coi-bramblewood/1.png";
const png = () => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
const decision = (over: Partial<Decision> = {}): Decision => ({ id: "d1", node: "/root", executionPath: "/root", item: null, kind: "judge", provider: "jev", model: "jev-1", status: "answered",
  questions: {}, answers: {}, rule: { kind: "judge" }, action: null, cost_usd: 0.0001, latency_ms: 300, evidence: [], state: null,
  images: [{ token: "<page1>", ref: PAGE, url: null }], ...over } as unknown as Decision);
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

async function mount(element: ReturnType<typeof createElement>) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(element));
  return host;
}
const shownSrcs = (host: Element) => [...host.querySelectorAll("img")].map((img) => img.getAttribute("src"));

describe("a run file's image in the node drawer", () => {
  it("asks the host's function for the file and draws the Blob it gives, never a server URL", async () => {
    const readFile = vi.fn<ReadRunFile>(async () => png());
    const host = await mount(createElement(VerdictCard, { d: decision(), readFile, zoom: () => {} }));
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile.mock.calls[0]![0]).toBe(PAGE);
    expect(readFile.mock.calls[0]![1]).toBeInstanceOf(AbortSignal);
    expect(shownSrcs(host)).toEqual(["blob:1"]);
    expect(host.innerHTML).not.toContain("/v2/");
  });
  it("says it is reading the file until the Blob comes", async () => {
    let give: (blob: Blob) => void = () => {};
    const readFile: ReadRunFile = () => new Promise((resolve) => { give = resolve; });
    const host = await mount(createElement(VerdictCard, { d: decision(), readFile, zoom: () => {} }));
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Reading");
    await act(async () => give(png()));
    await settle();
    expect(shownSrcs(host)).toEqual(["blob:1"]);
  });
  it("revokes its object URL when it goes, and reads nothing again for a new function on a re-render", async () => {
    const first = vi.fn<ReadRunFile>(async () => png());
    const host = await mount(createElement(VerdictCard, { d: decision(), readFile: first, zoom: () => {} }));
    await settle();
    // The live graph is read every second and its host passes a new arrow each render: the same file is not read again.
    const second = vi.fn<ReadRunFile>(async () => png());
    await act(async () => root!.render(createElement(VerdictCard, { d: decision(), readFile: second, zoom: () => {} })));
    await settle();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(shownSrcs(host)).toEqual(["blob:1"]);
    expect(revoked).toEqual([]);
    act(() => root!.unmount());
    root = undefined;
    expect(revoked).toEqual(["blob:1"]);
  });
  it("aborts a read still going when it goes, and makes no object URL for its late Blob", async () => {
    let give: (blob: Blob) => void = () => {};
    let signal: AbortSignal | undefined;
    const readFile: ReadRunFile = (_ref, s) => { signal = s; return new Promise((resolve) => { give = resolve; }); };
    await mount(createElement(VerdictCard, { d: decision(), readFile, zoom: () => {} }));
    act(() => root!.unmount());
    root = undefined;
    expect(signal?.aborted).toBe(true);
    give(png());
    await Promise.resolve();
    expect(made).toEqual([]);
  });
  it("names the file when its read fails, and draws no image", async () => {
    const readFile = vi.fn<ReadRunFile>(async () => { throw new Error("403 forbidden"); });
    const host = await mount(createElement(VerdictCard, { d: decision(), readFile, zoom: () => {} }));
    await settle();
    expect(host.querySelector("img")).toBeNull();
    const said = host.querySelector('[role="status"]')?.textContent ?? "";
    expect(said).toContain(PAGE);
    expect(said).toContain("403 forbidden");
  });
  it("reads a tool's rendered page the same way, and the zoomed page too", async () => {
    const readFile = vi.fn<ReadRunFile>(async () => png());
    const e: Effect = { node: "/root", executionPath: "/root", item: null, tool: "pdf_pages", status: "done", input: {}, output: { pages: [{ page: 1, image: PAGE }] }, startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-01T00:00:01Z" };
    const workflow = { v: 2, name: "t", root: { node: "call", label: "pages", tool: "pdf_pages", input: {} } };
    const g = { run: { id: "r", agent: "a", revision: "1", status: "completed", paused: false, startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-01T00:00:02Z" },
      workflow, graph: workflowGraph(workflow), decisions: [], effects: [e], totals: { cost_usd: 0, decisions: 0, effects: 1, elapsed_ms: 2000 }, nodes: { "/root": { status: "done" } } } as unknown as RunGraph;
    const host = await mount(createElement(NodeDrawer, { data: g, selected: { path: "/root", item: null }, onSelect: () => {}, onClose: () => {}, readFile }));
    await settle();
    expect(readFile.mock.calls.map(([ref]) => ref)).toEqual([PAGE]);
    expect(shownSrcs(host)).toEqual(["blob:1"]);
    await act(async () => (host.querySelector(`[aria-label="Open page 1"]`) as HTMLButtonElement).click());
    await settle();
    expect(readFile.mock.calls.map(([ref]) => ref)).toEqual([PAGE, PAGE]);
    expect(shownSrcs(document.body)).toEqual(["blob:1", "blob:2"]);
  });
  it("reads a file only once its place nears the view, as a lazy image loads", async () => {
    let near: (seen: boolean) => void = () => {};
    const watched: Element[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(tell: (entries: { isIntersecting: boolean }[]) => void) { near = (seen) => tell([{ isIntersecting: seen }]); }
      observe(el: Element) { watched.push(el); }
      disconnect() {}
    });
    const readFile = vi.fn<ReadRunFile>(async () => png());
    const host = await mount(createElement(VerdictCard, { d: decision(), readFile, zoom: () => {} }));
    await settle();
    expect(readFile).not.toHaveBeenCalled();
    expect(watched).toHaveLength(1);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Reading");
    await act(async () => near(false));
    expect(readFile).not.toHaveBeenCalled();
    await act(async () => near(true));
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(shownSrcs(host)).toEqual(["blob:1"]);
  });
  it("never draws a URL it revoked, nor another file's, when its file changes and comes back", async () => {
    // A map's drawer on item 1, then item 2, then item 1 again: the same image place shows A, then B, then A. B's read is
    // still going when A comes back, and A's second read takes its time.
    const A = "pages/item-1/1.png";
    const B = "pages/item-2/1.png";
    const fileOf = new WeakMap<Blob, string>();
    const madeFor = new Map<string, string>();
    vi.mocked(URL.createObjectURL).mockImplementation((blob) => {
      made.push(`blob:${made.length + 1}`);
      madeFor.set(made.at(-1)!, fileOf.get(blob as Blob)!);
      return made.at(-1)!;
    });
    const reads: { ref: string; give: () => void }[] = [];
    const readFile: ReadRunFile = (ref) => new Promise((resolve) => {
      reads.push({ ref, give: () => { const blob = png(); fileOf.set(blob, ref); resolve(blob); } });
    });
    // Every commit's images, taken before that commit's effects run: what the page shows between two effects counts too.
    let showing = A;
    let host: Element | undefined;
    const drawn: { file: string; src: string | null; revoked: boolean }[] = [];
    const seen = () => { for (const src of host ? shownSrcs(host) : []) drawn.push({ file: showing, src, revoked: revoked.includes(src ?? "") }); };
    const card = (ref: string) => createElement(Profiler, { id: "card", onRender: seen }, createElement(VerdictCard, { d: decision({ images: [{ token: "<page1>", ref, url: null }] } as Partial<Decision>), readFile, zoom: () => {} }));
    const show = async (ref: string) => { showing = ref; await act(async () => root!.render(card(ref))); await settle(); seen(); };

    host = await mount(card(A));
    await act(async () => reads[0]!.give());
    await settle();
    expect(shownSrcs(host)).toEqual(["blob:1"]);
    await show(B);
    expect(revoked).toEqual(["blob:1"]);
    await show(A);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toContain(`Reading ${A}`);
    await act(async () => reads.at(-1)!.give());
    await settle();
    expect(reads.map((r) => r.ref)).toEqual([A, B, A]);
    expect(shownSrcs(host)).toEqual(["blob:2"]);
    expect(drawn.filter((d) => d.revoked)).toEqual([]);
    expect(drawn.filter((d) => madeFor.get(d.src ?? "") !== d.file)).toEqual([]);
  });
  it("draws a provider's http(s) image as it is: it is not the server's", async () => {
    const readFile = vi.fn<ReadRunFile>(async () => png());
    const host = await mount(createElement(VerdictCard, { d: decision({ images: [{ token: "<p>", ref: "", url: "https://images.example/page.png" }] } as Partial<Decision>), readFile, zoom: () => {} }));
    await settle();
    expect(readFile).not.toHaveBeenCalled();
    expect(shownSrcs(host)).toEqual(["https://images.example/page.png"]);
  });
});
