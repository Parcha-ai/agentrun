import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowEditor } from "@/workflow-ui/components/WorkflowEditor";
import { ClientError } from "@/lib/client";
import { WORKFLOW_STARTER } from "@/lib/workflowStarter";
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
  it("opens on the graph alone: Code shows the JSON beside it, the header's problems open it, and broken JSON keeps it open", async () => {
    vi.useFakeTimers();
    const code = () => box.querySelector<HTMLElement>("[data-code]")!;
    const button = (words: RegExp) => [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => words.test(b.textContent ?? ""))!;
    const validate = vi.fn(async (): Promise<WorkflowCheck> => ({ ok: false, issues: [{ path: "/root/steps/0", code: "NODE_FIELD_INVALID", message: "Step a is wrong." }], warnings: [] }));
    await mount({ text: JSON.stringify(wf(["a"]), null, 2), onText: () => {}, validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(code().className).toMatch(/\bhidden\b/);
    expect((box.firstElementChild as HTMLElement).className).not.toMatch(/xl:grid-cols-/);
    // The check's result stays in view: its problems open the code, where they are listed.
    await act(async () => { button(/^1 problem$/).click(); });
    expect(code().className).not.toMatch(/\bhidden\b/);
    expect(button(/^Code$/).getAttribute("aria-pressed")).toBe("true");
    await act(async () => { button(/^Code$/).click(); });
    expect(code().className).toMatch(/\bhidden\b/);
    // JSON that does not parse can only be fixed in the code: it opens, and Code cannot hide it.
    await act(async () => { root!.render(createElement(WorkflowEditor, { text: "{", onText: () => {}, validate })); });
    expect(code().className).not.toMatch(/\bhidden\b/);
    expect(button(/^Code$/).disabled).toBe(true);
    // Fixed, it stays open where the person is typing, until Code hides it.
    await act(async () => { root!.render(createElement(WorkflowEditor, { text: JSON.stringify(wf(["a"]), null, 2), onText: () => {}, validate })); });
    expect(code().className).not.toMatch(/\bhidden\b/);
    expect(button(/^Code$/).disabled).toBe(false);
    expect(button(/^Code$/).getAttribute("aria-pressed")).toBe("true");
    await act(async () => { button(/^Code$/).click(); });
    expect(code().className).toMatch(/\bhidden\b/);
  });
  it("opens with broken JSON in the code, and keeps the code open once the JSON is fixed", async () => {
    const code = () => box.querySelector<HTMLElement>("[data-code]")!;
    await mount({ text: "{", onText: () => {} });
    expect(code().className).not.toMatch(/\bhidden\b/);
    await act(async () => { root!.render(createElement(WorkflowEditor, { text: JSON.stringify(wf(["a"]), null, 2), onText: () => {} })); });
    expect(code().className).not.toMatch(/\bhidden\b/);
  });
  it("counts reordered steps as a change, not as the same revision", async () => {
    await mount({ text: JSON.stringify(wf(["b", "a", "c"]), null, 2), onText: () => {}, base: wf(["a", "b", "c"]), baseLabel: "rev 1" });
    expect(box.textContent).not.toContain("same as rev 1");
    expect(box.textContent).toMatch(/moved|connections? changed/);
  });
  it("keeps each header to one row: the change summary and the check's words are cut short, with the whole in a title", async () => {
    vi.useFakeTimers();
    const validate = vi.fn(async () => ({ ok: true, issues: [], warnings: [] }));
    await mount({ text: JSON.stringify(wf(["a", "b"]), null, 2), onText: () => {}, base: wf(["a"]), baseLabel: "revision 1, the saved one", validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    const summary = box.querySelector<HTMLElement>("[title*='1 new']")!;
    expect(summary.title).toMatch(/^\d+ nodes?, 1 new · 1 connection changed since revision 1, the saved one$/);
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
    await mount({ text: JSON.stringify(wf(["a", "b"]), null, 2), onText: () => {}, base: wf(["a"]), baseLabel: "revision 1, the saved one", defaultShowCode: true });
    const grid = box.firstElementChild as HTMLElement;
    // A bare fr track is at least as wide as its content's min-content; the header's words do not wrap, so they would set it.
    expect(grid.className).toMatch(/xl:grid-cols-\[minmax\(420px,5fr\)_minmax\(0,7fr\)\]/);
    for (const column of grid.children) expect((column as HTMLElement).className).toMatch(/\bmin-w-0\b/);
    const summary = box.querySelector<HTMLElement>("[title*='1 new']")!;
    expect(summary.className).toMatch(/\bmin-w-0\b/);
    expect(summary.className).toMatch(/\btruncate\b/);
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
    // The starter, which the console's own checks find no problem in: the failed check is all there is to say.
    await mount({ text: JSON.stringify(WORKFLOW_STARTER, null, 2), onText: () => {}, validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(box.textContent).toContain("server check failed");
    expect(box.textContent).not.toContain("checking...");
    // With the code hidden, the graph's header says the check failed, never Valid, and has its own Retry.
    const code = box.querySelector<HTMLElement>("[data-code]")!;
    expect(code.className).toMatch(/\bhidden\b/);
    const header = box.querySelector("[aria-label='Undo']")!.parentElement!.parentElement!;
    expect(code.contains(header)).toBe(false);
    const failed = header.querySelector<HTMLElement>("[data-check-failed]")!;
    expect(failed.textContent).toBe("Check failedRetry");
    expect(failed.title).toContain("boom");
    expect(header.textContent).not.toContain("Valid");
    // Its reason is in words under the header, not only in a title a phone cannot hover, and the list says it is partial.
    const why = box.querySelector<HTMLElement>("[data-check-failed-why]")!;
    expect(why.textContent).toContain("The server's check failed: boom.");
    expect(why.textContent).toContain("The console's own checks find no problem.");
    expect(box.querySelector("[aria-label='Problems']")!.textContent).toContain("The server's check failed, so its own are not listed here");
    await act(async () => { [...failed.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(validate).toHaveBeenCalledTimes(2);
    // The code's own Retry asks again too.
    const retry = [...code.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
    await act(async () => { retry.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(validate).toHaveBeenCalledTimes(3);
  });
  it("says a check that failed with no words by its status, and no reason once the check answers", async () => {
    vi.useFakeTimers();
    let fail = true;
    const validate = vi.fn(async (): Promise<WorkflowCheck> => { if (fail) throw Object.assign(new Error(""), { status: 502 }); return { ok: true, issues: [], warnings: [] }; });
    await mount({ text: JSON.stringify(WORKFLOW_STARTER, null, 2), onText: () => {}, validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(box.querySelector("[data-check-failed-why]")!.textContent).toContain("The server's check failed: the server answered 502.");
    fail = false;
    await act(async () => { [...box.querySelectorAll<HTMLButtonElement>("[data-check-failed] button")][0]!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(box.querySelector("[data-check-failed-why]")).toBeNull();
  });
  it("puts the graph's header, with Code, before the code in the page, and the graph after both", async () => {
    await mount({ text: JSON.stringify(wf(["a"]), null, 2), onText: () => {}, defaultShowCode: true });
    // Under xl the panes stack in one column in the page's order, which is also the keyboard's: header, code, graph.
    const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const header = box.querySelector<HTMLElement>("[data-graph-header]")!, code = box.querySelector<HTMLElement>("[data-code]")!;
    const canvas = box.querySelector<HTMLElement>("[data-canvas]")!;
    expect(header.querySelector("[aria-controls]")?.textContent).toBe("Code");
    expect(follows(header, code)).toBe(true);
    expect(follows(code, canvas)).toBe(true);
    // At xl, grid lines put the code in the first column across both rows, and the header and the graph in the second.
    const top = box.querySelector<HTMLElement>("[data-graph-top]")!, pane = box.querySelector<HTMLElement>("[data-graph-pane]")!;
    expect((box.firstElementChild as HTMLElement).className).toMatch(/\bxl:grid-rows-\[auto_1fr\]/);
    expect(code.className).toMatch(/\bxl:col-start-1\b.*\bxl:row-span-2\b/);
    expect(top.className).toMatch(/\bxl:col-start-2 xl:row-start-1\b/);
    expect(pane.className).toMatch(/\bxl:col-start-2 xl:row-start-2\b/);
    expect(top.contains(header) && pane.contains(canvas)).toBe(true);
    // With the code hidden, nothing asks for a second column.
    await act(async () => { header.querySelector<HTMLButtonElement>("[aria-controls]")!.click(); });
    expect(top.className).not.toMatch(/col-start/);
    expect(pane.className).not.toMatch(/col-start/);
  });
  it("lets a long reason for a failed check wrap, and says when the problems listed include a refused save's", async () => {
    vi.useFakeTimers();
    const validate = vi.fn(async () => { throw new ClientError(502, "bad_gateway", `upstream ${"x".repeat(120)} refused`); });
    await mount({ text: JSON.stringify(WORKFLOW_STARTER, null, 2), onText: () => {}, validate, serverIssues: [{ path: "", message: "The save was refused." }] });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    const why = box.querySelector<HTMLElement>("[data-check-failed-why]")!;
    expect(why.className).toMatch(/\bbreak-words\b/);
    expect(why.className).toMatch(/\bmin-w-0\b/);
    expect(why.textContent).toContain("The problems listed are the console's own checks and those the server gave for the last save.");
  });
  it("lets the keyboard leave the JSON: Tab indents, Shift+Tab and Esc then Tab move on, and the pane says so", async () => {
    const text = JSON.stringify(wf(["a"]), null, 2);
    const onText = vi.fn();
    await mount({ text, onText });
    const area = box.querySelector("textarea")!;
    const key = async (init: KeyboardEventInit) => {
      const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      await act(async () => { area.dispatchEvent(e); });
      return e.defaultPrevented;
    };
    area.setSelectionRange(0, 0);
    // Shift+Tab goes back to the control before the code; it neither indents nor stays.
    expect(await key({ key: "Tab", shiftKey: true })).toBe(false);
    expect(onText).not.toHaveBeenCalled();
    // Tab indents, as in a code editor.
    expect(await key({ key: "Tab" })).toBe(true);
    expect(onText).toHaveBeenCalledTimes(1);
    expect(onText.mock.calls[0]![0]).toBe(`  ${text}`);
    // Esc, then Tab, moves on to the graph; the next Tab in the pane indents again.
    expect(await key({ key: "Escape" })).toBe(false);
    expect(await key({ key: "Tab" })).toBe(false);
    expect(onText).toHaveBeenCalledTimes(1);
    expect(await key({ key: "Tab" })).toBe(true);
    expect(onText).toHaveBeenCalledTimes(2);
    // Esc followed by typing is forgotten: the Tab after it indents.
    await key({ key: "Escape" });
    await key({ key: "a" });
    expect(await key({ key: "Tab" })).toBe(true);
    // A person who arrives in the pane learns how to leave it.
    const hint = document.getElementById(area.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toBe("Tab indents. Esc, then Tab, moves on; Shift+Tab goes back.");
  });
  it("read-only shows the graph marked against the current revision, takes no edit, asks no check and lists no problems", async () => {
    vi.useFakeTimers();
    const validate = vi.fn(async () => ({ ok: true, issues: [], warnings: [] }));
    const onText = vi.fn();
    await mount({ text: JSON.stringify(wf(["a", "old"]), null, 2), onText, base: wf(["a"]), baseLabel: "rev 3, the current one", readOnly: true, validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(validate).not.toHaveBeenCalled();
    expect(box.textContent).toContain("Read-only");
    expect(box.textContent).toMatch(/1 new · 1 connection changed since rev 3, the current one/);
    expect(box.querySelector("[aria-label=\"The workflow's graph\"]")?.textContent).toMatch(/old[\s\S]*NEW/);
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
  it("reads by the title the host gives the tool, and keeps its server", async () => {
    const tool = { name: "mcp:linear/create_issue", title: "Create an issue", available: true, calls: true };
    await mount({ text: JSON.stringify(flow), onText: () => {}, nodeFormOptions: { capabilities: { tools: [tool] } } });
    const card = box.querySelector('svg g[data-path="/root/steps/0"]')!;
    expect(card.querySelector(".kind")?.textContent).toBe("call · Create an issue on linear");
    expect(card.textContent, "its hover words too").not.toContain("create_issue");
  });
});
