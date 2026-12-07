import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunBar } from "./RunBar";
import type { Agent } from "@/lib/agentForm";
import { SERVED_AGENT } from "@/test/agent";
import { ClientError } from "@/lib/client";
import { CODING_AGENT_PREFERENCE } from "@/lib/codingAgentLinks";
import "@/test/picker";

// The run bar's Spend cap box: a cap for this run alone, on an agentic agent. A typed amount goes out as the start's
// max_cost_usd; an empty box sends none, so the agent's default cap applies, and the box shows that default as its
// placeholder. A refusal of the cap (a 422 naming max_cost_usd) is said at the box in the server's words. A workflow run
// takes no cap (the server refuses one), so a workflow agent's bar has no box.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  localStorage.clear();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.restoreAllMocks();
});

const agent = (definition: Partial<Agent["definition"]> = {}, kind: Agent["kind"] = "agentic"): Agent => ({
  ...SERVED_AGENT, agent_id: "capper", kind, revision: "rv1", revisions: 1, archived_at: null,
  definition: { version: 1, name: "Capper", instructions: "Answer.", harness: "pi", skills: [], tools: ["read"], ...definition },
});

function mount(a: Agent, refuse?: ClientError, freeNote?: string | null) {
  const starts: Record<string, unknown>[] = [];
  const v2 = { startRun: async (_id: string, body: Record<string, unknown>) => { starts.push(body); if (refuse) throw refuse; return { run: { run_id: "r1" }, status: 202 }; } };
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(RunBar, { agent: a, efforts: ["low", "high"], v2: v2 as never, go: () => {}, freeNote,
    upload: async (file) => ({ file_id: "attached", path: file.name, size_bytes: file.size, content_type: file.type, sha256: "", status: "ready" }),
  })));
  const set = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const box = () => host.querySelector<HTMLInputElement>('input[aria-label="Spend cap"]');
  const write = (text: string) => set(host.querySelector("textarea")!, text);
  const run = () => act(async () => { [...host.querySelectorAll("button")].find((b) => /^Run$/.test((b.textContent ?? "").trim()))!.click(); });
  const runButton = () => [...host.querySelectorAll("button")].find((b) => /^Run$/.test((b.textContent ?? "").trim()))!;
  const issue = () => host.querySelector('[data-issue="max_cost_usd"]')?.textContent ?? null;
  return { host, starts, box, set, write, run, runButton, issue };
}

describe("RunBar, the Spend cap box", () => {
  it("says a free model's limit on requests under the box, and nothing for a paid one", () => {
    const free = mount(agent(), undefined, "free model: up to 60 requests");
    expect(free.host.querySelector('[data-note="free-requests"]')?.textContent).toBe("free model: up to 60 requests");
    act(() => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";
    expect(mount(agent()).host.querySelector('[data-note="free-requests"]')).toBeNull();
  });

  it("sends a typed cap as the start's max_cost_usd", async () => {
    const m = mount(agent({ max_cost_usd: 0.5 }));
    expect(m.box()).not.toBeNull();
    m.write("hi");
    m.set(m.box()!, "0.75");
    await m.run();
    expect(m.starts).toEqual([{ input: { content: "hi" }, max_cost_usd: 0.75 }]);
  });

  it("an empty box sends no cap, and shows the agent's default cap as its placeholder", async () => {
    const m = mount(agent({ max_cost_usd: 0.5 }));
    expect(m.box()!.value).toBe("");
    expect(m.box()!.getAttribute("placeholder")).toBe("$0.50");
    m.write("hi");
    await m.run();
    expect(m.starts).toEqual([{ input: { content: "hi" } }]);
  });

  it("with no default cap on the agent, the placeholder says the run has none", () => {
    const m = mount(agent());
    expect(m.box()!.getAttribute("placeholder")).toBe("none");
  });

  it("a workflow agent's bar has no box, and its start carries no cap", async () => {
    const m = mount(agent({ workflow: { v: 2, name: "w", root: { node: "code", label: "a", code: "(s) => s" } } as never }, "workflow"));
    expect(m.box()).toBeNull();
    m.set(m.host.querySelector("textarea")!, "{}");
    await m.run();
    expect(m.starts).toEqual([{ input: {} }]);
  });

  it("a cap that is not a positive number is said at the box, and Run sends nothing", async () => {
    const m = mount(agent());
    m.write("hi");
    m.set(m.box()!, "-1");
    expect(m.issue()).toBe("A spend cap is a positive number of dollars.");
    expect(m.runButton().disabled).toBe(true);
    await m.run();
    expect(m.starts).toEqual([]);
  });

  const handoffButton = (m: ReturnType<typeof mount>) => [...m.host.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Run with your coding agent")!;
  const handoff = async (m: ReturnType<typeof mount>) => {
    await act(async () => { handoffButton(m).click(); });
    for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    return document.querySelector<HTMLElement>('[role="dialog"]')!;
  };

  it("a typed cap reaches the coding-agent handoff's request, and an empty box hands over none", async () => {
    const typed = mount(agent());
    typed.write("hi");
    typed.set(typed.box()!, "0.75");
    const withCap = await handoff(typed);
    expect(withCap.querySelector("textarea")!.value).toContain('"max_cost_usd": 0.75');
    act(() => root?.unmount()); document.body.innerHTML = "";
    const empty = mount(agent());
    empty.write("hi");
    const without = await handoff(empty);
    expect(without.querySelector("textarea")!.value).toMatch(/POST (?:https?:\/\/[^/]+)?\/v2\/agents\/capper\/runs/);
    expect(without.querySelector("textarea")!.value).not.toContain("max_cost_usd");
  });

  it("a cap that is not a number turns the handoff off and says why at the button", () => {
    const m = mount(agent());
    m.write("hi");
    m.set(m.box()!, "abc");
    const b = handoffButton(m);
    expect(b.disabled).toBe(true);
    expect(b.getAttribute("title")).toContain("spend cap");
  });

  it("disables the handoff while a picked file belongs to the run bar", async () => {
    const m = mount(agent());
    const input = m.host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["notes"], "notes.txt")] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(handoffButton(m).disabled).toBe(true);
    expect(handoffButton(m).title).toContain("Remove the attached files first");
  });

  it.each([false, true])("reviews and copies the edited run without starting it (clipboard refused: %s)", async (refused) => {
    localStorage.setItem(CODING_AGENT_PREFERENCE, "codex");
    const writeText = refused ? vi.fn().mockRejectedValue(new Error("Clipboard refused")) : vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const m = mount(agent());
    m.write("First draft");
    m.write("The latest input");
    act(() => m.host.querySelector<HTMLButtonElement>('button[aria-label="Effort"]')!.click());
    act(() => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === "high")!.click());
    const dialog = await handoff(m);
    const draft = dialog.querySelector("textarea")!;
    expect(draft.value).toContain('"content": "The latest input"');
    expect(draft.value).toContain('"revision": "rv1"');
    expect(draft.value).toContain('"effort": "high"');
    expect(writeText).not.toHaveBeenCalled();
    m.set(draft, "Review and run this later.");
    const copy = [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Copy prompt")!;
    await act(async () => { copy.click(); });
    expect(writeText).toHaveBeenCalledWith("Review and run this later.");
    expect(m.starts).toEqual([]);
    if (refused) {
      expect(document.activeElement).toBe(draft);
      expect(draft.value.slice(draft.selectionStart, draft.selectionEnd)).toBe("Review and run this later.");
    }
  });

  it.each([
    { current: null, blocked: false, destination: "Codex CLI", saved: "codex-cli" },
    { current: "claude", blocked: false, destination: "Claude Code app", saved: "claude" },
    { current: null, blocked: true, destination: "Codex CLI", saved: null },
  ])("uses $destination when the current key is $current and writes are blocked: $blocked", async ({ current, blocked, destination, saved }) => {
    localStorage.setItem("agentrun.coding-agent", "codex-cli");
    if (current) localStorage.setItem(CODING_AGENT_PREFERENCE, current);
    if (blocked) vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Write blocked", "QuotaExceededError"); });
    const dialog = await handoff(mount(agent()));
    expect(dialog.textContent).toContain(destination);
    expect(localStorage.getItem(CODING_AGENT_PREFERENCE)).toBe(saved);
  });

  it("the phone's controls wrap instead of overflowing the row", () => {
    const m = mount(agent());
    const controls = m.host.querySelector("[data-controls]")!;
    expect(controls.className).toContain("max-sm:flex-wrap");
    expect(controls.className).toContain("max-sm:min-w-0");
    expect(controls.className).toContain("sm:shrink-0");
    expect(controls.className).not.toMatch(/(^|\s)shrink-0/);
  });

  it("a start refused for its cap says the server's words at the box, and not again in the list under the refusal", async () => {
    const said = "Raise the cap to at least $0.10: one request of this model can cost that much.";
    const refusal = Object.assign(new ClientError(422, "input_invalid", "The request's fields are not valid."), { fields: [{ field: "max_cost_usd", reason: "below_least", message: said }] });
    const m = mount(agent(), refusal);
    m.write("hi");
    m.set(m.box()!, "0.01");
    await m.run();
    expect(m.starts).toEqual([{ input: { content: "hi" }, max_cost_usd: 0.01 }]);
    expect(m.issue()).toBe(said);
    const alert = m.host.querySelector('[role="alert"]:not([data-issue])')!;
    expect(alert.textContent).toContain("The run did not start: The request's fields are not valid.");
    expect(alert.textContent).not.toContain(said);
  });
});
