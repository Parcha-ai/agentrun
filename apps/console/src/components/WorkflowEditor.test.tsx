import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowEditor } from "@/workflow-ui/components/WorkflowEditor";
import { ClientError } from "@/lib/client";
import type { WorkflowCheck } from "@/workflow-ui/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
let box: HTMLDivElement;
afterEach(() => { act(() => root?.unmount()); vi.useRealTimers(); document.body.innerHTML = ""; });

const step = (label: string) => ({ node: "code", label, code: "(s) => s" });
const wf = (labels: string[]) => ({ v: 2, name: "t", root: { node: "chain", steps: labels.map(step) } });
const mount = async (props: Parameters<typeof WorkflowEditor>[0]) => {
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
  await act(async () => { root!.render(createElement(WorkflowEditor, props)); });
};

describe("WorkflowEditor", () => {
  it("counts reordered steps as a change, not as the same revision", async () => {
    await mount({ text: JSON.stringify(wf(["b", "a", "c"]), null, 2), onText: () => {}, base: wf(["a", "b", "c"]), baseLabel: "rev 1" });
    expect(box.textContent).not.toContain("Same as rev 1");
    expect(box.textContent).toMatch(/moved|connections? changed/);
  });
  it("keeps each header to one row: the change summary and the check's words are cut short, with the whole in a title", async () => {
    vi.useFakeTimers();
    const validate = vi.fn(async () => ({ ok: true, issues: [], warnings: [] }));
    await mount({ text: JSON.stringify(wf(["a", "b"]), null, 2), onText: () => {}, base: wf(["a"]), baseLabel: "revision 1, the saved one", validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    const summary = box.querySelector<HTMLElement>("[title^='1 new']")!;
    expect(summary.title).toBe("1 new · 1 connection changed against revision 1, the saved one");
    expect(summary.className).toMatch(/\btruncate\b/);
    const checked = box.querySelector<HTMLElement>("[title='checked by the server']")!;
    expect(checked.className).toMatch(/\btruncate\b/);
    // Undo and redo sit in the summary's row, which does not wrap.
    const row = summary.parentElement!;
    expect(row.querySelector("[aria-label='Undo']")).toBeTruthy();
    expect(row.className).not.toMatch(/flex-wrap/);
    expect(checked.parentElement!.className).not.toMatch(/flex-wrap/);
  });
  it("lets the graph's column be narrower than its header's words, so the words give way and nothing runs off the page", async () => {
    await mount({ text: JSON.stringify(wf(["a", "b"]), null, 2), onText: () => {}, base: wf(["a"]), baseLabel: "revision 1, the saved one" });
    const grid = box.firstElementChild as HTMLElement;
    // A bare fr track is at least as wide as its content's min-content; the header's words do not wrap, so they would set it.
    expect(grid.className).toMatch(/2xl:grid-cols-\[minmax\(360px,4fr\)_minmax\(0,8fr\)\]/);
    for (const column of grid.children) expect((column as HTMLElement).className).toMatch(/\bmin-w-0\b/);
    const summary = box.querySelector<HTMLElement>("[title^='1 new']")!;
    expect(summary.className).toMatch(/\bmin-w-0\b/);
    expect(summary.className).toMatch(/\btruncate\b/);
  });
  it("below 2xl shows the graph with the node's properties beside it, and the JSON one click away with its problem count", async () => {
    vi.useFakeTimers();
    const answer: WorkflowCheck = { ok: false, issues: [{ path: "/root/steps/0", code: "NODE_FIELD_INVALID", message: "Step a is wrong." }], warnings: [] };
    await mount({ text: JSON.stringify(wf(["a", "b"]), null, 2), onText: () => {}, validate: vi.fn(async () => answer) });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    const pane = (name: string) => box.querySelector<HTMLElement>(`[data-pane="${name}"]`)!;
    const hidden = (el: HTMLElement) => /(^|\s)max-2xl:hidden(\s|$)/.test(el.className);
    expect([hidden(pane("graph")), hidden(pane("json"))]).toEqual([false, true]);
    // The canvas and the properties sit side by side from xl, the properties a fixed column.
    const properties = box.querySelector<HTMLElement>("[aria-label='Node properties']")!;
    expect(properties.className).toMatch(/\bxl:w-96\b/);
    expect(properties.parentElement!.className).toMatch(/\bxl:flex-row\b/);
    const json = [...box.querySelectorAll<HTMLButtonElement>("[data-pane='graph'] button")].find((b) => b.textContent?.startsWith("JSON"))!;
    expect(json.textContent).toBe("JSON · 1");
    await act(async () => { json.click(); });
    expect([hidden(pane("graph")), hidden(pane("json"))]).toEqual([true, false]);
    // At 2xl all three show: the switch is hidden there.
    expect(json.parentElement!.className).toMatch(/\b2xl:hidden\b/);
  });
  it("counts the warnings in its header beside the problems, as the canvas and the problems list tell them apart", async () => {
    vi.useFakeTimers();
    const header = () => [...box.querySelectorAll("span")].find((s) => s.textContent === "workflow.json")!.parentElement!;
    const answer: WorkflowCheck = { ok: false, issues: [{ path: "/root/steps/0", code: "NODE_FIELD_INVALID", message: "Step a is wrong." }], warnings: [{ path: "/root/steps/1", message: "Step b may be wrong." }] };
    const validate = vi.fn(async () => answer);
    await mount({ text: JSON.stringify(wf(["a", "b"]), null, 2), onText: () => {}, validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    // One of each: the list holds both, and the header says both.
    expect(box.querySelectorAll("[aria-label='Problems'] li")).toHaveLength(2);
    expect(header().textContent).toContain("1 problem · 1 warning");
    // Warnings alone: the server takes the workflow, and the header says so and counts them.
    answer.ok = true; answer.issues = []; answer.warnings.push({ path: "", message: "The workflow may be slow." });
    await act(async () => { root!.render(createElement(WorkflowEditor, { text: JSON.stringify(wf(["a", "c"]), null, 2), onText: () => {}, validate })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(header().textContent).toContain("Valid · 2 warnings");
    expect(header().textContent).not.toContain("problem");
  });
  it("names a failed server check, shows the local checks, and asks again on Retry", async () => {
    vi.useFakeTimers();
    const validate = vi.fn(async () => { throw new ClientError(500, "internal", "boom"); });
    await mount({ text: JSON.stringify(wf(["a"]), null, 2), onText: () => {}, validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(box.textContent).toContain("server check failed");
    expect(box.textContent).not.toContain("checking...");
    const retry = [...box.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
    await act(async () => { retry.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(validate).toHaveBeenCalledTimes(2);
  });
  it("read-only shows the graph marked against the current revision, takes no edit, asks no check and lists no problems", async () => {
    vi.useFakeTimers();
    const validate = vi.fn(async () => ({ ok: true, issues: [], warnings: [] }));
    const onText = vi.fn();
    await mount({ text: JSON.stringify(wf(["a", "old"]), null, 2), onText, base: wf(["a"]), baseLabel: "rev 3, the current one", readOnly: true, validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(validate).not.toHaveBeenCalled();
    expect(box.textContent).toContain("Read-only");
    expect(box.textContent).toMatch(/1 new · 1 connection changed against rev 3, the current one/);
    expect(box.querySelector("svg")?.textContent).toMatch(/old[\s\S]*NEW/);
    const area = box.querySelector("textarea")!;
    expect(area.readOnly).toBe(true);
    await act(async () => { area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); });
    expect(onText).not.toHaveBeenCalled();
    expect(box.querySelector("[aria-label='Problems']")).toBeNull();
    expect(box.textContent).not.toMatch(/checking\.\.\.|checked by the server|Valid|server checks the workflow again when you save/);
    expect([...box.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Retry");
  });
});

// The editor edits the workflow's JSON as text: an MCP call node's graph card reads "<tool> on <server>" with its MCP
// badge, and what the editor writes back keeps the raw `mcp:<server>/<tool>` key as typed.
describe("WorkflowEditor, an MCP call node", () => {
  const flow = { v: 2, name: "t", root: { node: "chain", steps: [{ node: "call", label: "file the bug", via: "tool", tool: "mcp:linear/create_issue", args: {}, as: "issue" }] } };
  it("draws it as <tool> on <server> with an MCP badge, and an edit writes the raw key back unchanged", async () => {
    const text = JSON.stringify(flow, null, 2);
    const onText = vi.fn();
    await mount({ text, onText });
    const card = box.querySelector('svg g[data-path="/root/steps/0"]')!;
    expect(card.querySelector(".kind")?.textContent).toBe("call · create_issue on linear");
    expect([...card.querySelectorAll(".badge")].map((x) => x.textContent)).toEqual(["MCP"]);
    // An edit elsewhere (Tab inserts two spaces at the cursor) hands back the whole text, the key as it was.
    const area = box.querySelector("textarea")!;
    area.setSelectionRange(0, 0);
    await act(async () => { area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); });
    expect(onText).toHaveBeenCalledTimes(1);
    const written = onText.mock.calls[0]![0] as string;
    expect(written).toBe(`  ${text}`);
    expect(JSON.parse(written).root.steps[0].tool).toBe("mcp:linear/create_issue");
  });
});
