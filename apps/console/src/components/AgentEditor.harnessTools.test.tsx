import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentEditor, type EditorCaps, type Revision } from "./AgentEditor";
import { PerHarness } from "./ToolSettings";
import { type Agent, toolOffers, toolsOnSwitch } from "@/lib/agentForm";
import { SERVED_AGENT } from "@/test/agent";
import { placesOf } from "@/lib/place";
import { optionsOf, pick as pickOption, picker } from "@/test/picker";

// The agent editor's tools follow the harness: what it shows ticked, and what Save sends, is what the chosen harness runs
// on this server (capabilities' tools[].harnesses; features.mcp_client.harnesses for MCP grants), said before any save.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const ALL = ["pi", "claude-agent", "codex", "opencode"];
const caps: EditorCaps = {
  harnesses: ALL.map((id) => ({ id, available: true })),
  thinking: ["low"],
  tools: toolOffers([{ name: "read", available: true, harnesses: ALL }, { name: "ask_person", available: true, harnesses: ["pi"] }]),
  mcp: true,
  mcpHarnesses: ["pi", "claude-agent"],
};
const MCP = "mcp:crm/find_contact";
const agent = (over: Partial<Agent> = {}): Agent => ({ ...SERVED_AGENT, agent_id: "a1", kind: "agentic", revision: "rv2", revisions: 2, archived_at: null,
  definition: { version: 1, name: "mcp-test", instructions: "Do it.", harness: "pi", skills: [], tools: ["read", "ask_person", MCP] }, ...over });
const revisions: Revision[] = [{ revision: "rv2", version: 2, current: true, note: null, created_at: "2026-11-10T00:00:00Z" }, { revision: "rv1", version: 1, current: false, note: null, created_at: "2026-11-09T00:00:00Z" }];

function mount(a: Agent | null, start: "settings" | "tools" | "context" = "settings") {
  const sent: Record<string, unknown>[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(AgentEditor, { agent: a, revisions: a ? revisions : [], caps, step: start, onSave: async (f: Record<string, unknown>) => { sent.push(f); return null; } } as never)));
  const pick = (id: string) => pickOption(picker(host, "Runtime")!, id);
  const saveButton = () => [...host.querySelectorAll("button")].find((b) => /^(Create|Creating…|Save revision|Saving…|Saved)/.test(b.textContent?.trim() ?? ""))!;
  const save = async () => { await act(async () => { saveButton().click(); }); };
  const step = (label: string) => act(() => { [...host.querySelectorAll<HTMLButtonElement>('ol button, nav[aria-label="Agent settings sections"] ul button')].find((b) => b.textContent?.includes(label))!.click(); });
  const notice = () => host.querySelector('[role="status"][aria-label="Tools this harness doesn\'t run"]');
  const type = (sel: string, value: string) => act(() => {
    const el = host.querySelector(sel) as HTMLTextAreaElement | HTMLInputElement;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return { host, pick, save, saveButton, step, notice, type, sent };
}

describe("AgentEditor: a harness switch keeps no tool the new harness can't run", () => {
  it("unticks a tool the new harness doesn't run at once, says why before any save, and Save sends only what it runs", async () => {
    const t = mount(agent());
    await t.pick("claude-agent");
    // The reason is on the Settings step, where the switch was made, before Save.
    expect(t.notice()!.textContent).toContain("Claude doesn't run this tool here, so it's unticked.");
    expect(t.notice()!.textContent).toContain("ask_person: Runs on Pi here, not on Claude");
    expect(t.notice()!.textContent).not.toContain(MCP);
    // The Tools step shows it unticked, can't be ticked, with the same reason.
    t.step("Tools");
    const box = t.host.querySelector<HTMLInputElement>('input[type="checkbox"][value="ask_person"]')!;
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(true);
    expect(box.closest("label")!.textContent).toContain("Runs on Pi here, not on Claude");
    await t.save();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].harness).toBe("claude-agent");
    expect(t.sent[0].tools).toEqual(["read", MCP]);
  });

  it("takes MCP grants off a harness that runs no MCP tools here, and a switch back ticks everything again", async () => {
    const t = mount(agent());
    await t.pick("codex");
    const said = t.notice()!.textContent ?? "";
    expect(said).toContain("Codex doesn't run these tools here, so they're unticked. Switching back ticks them again.");
    expect(said).toContain("ask_person: Runs on Pi here, not on Codex");
    expect(said).toContain(`${MCP}: Codex doesn't run MCP tools here: Pi and Claude do`);
    // Through another harness and back: what pi runs is ticked again, and nothing is left to save.
    await t.pick("claude-agent");
    await t.pick("pi");
    expect(t.notice()).toBeNull();
    expect(t.saveButton().textContent).toBe("Saved · rev 2");
    expect(t.saveButton().disabled).toBe(true);
    t.step("Tools");
    expect(t.host.querySelector<HTMLInputElement>('input[type="checkbox"][value="ask_person"]')!.checked).toBe(true);
  });

  it("on a new agent whose tools were changed by hand, keeps that choice across a switch and back", async () => {
    const t = mount(null, "tools");
    // A new agent starts with pi's tools; unticking read by hand marks the tools as the person's own.
    await act(async () => { t.host.querySelector<HTMLInputElement>('input[type="checkbox"][value="read"]')!.click(); });
    t.step("Model & runtime");
    await t.pick("claude-agent");
    expect(t.notice()!.textContent).toContain("ask_person: Runs on Pi here, not on Claude");
    await t.pick("pi");
    t.step("Tools");
    expect(t.host.querySelector<HTMLInputElement>('input[type="checkbox"][value="read"]')!.checked).toBe(false);
    expect(t.host.querySelector<HTMLInputElement>('input[type="checkbox"][value="ask_person"]')!.checked).toBe(true);
  });

  it("keeps a tool capabilities don't list, for the server to judge", () => {
    expect(toolsOnSwitch("claude-agent", ["read", "a_future_tool", "ask_person"], [], caps.tools)).toEqual({ tools: ["read", "a_future_tool"], held: ["ask_person"] });
  });
});

describe("AgentEditor: Save follows the form", () => {
  it("is off with nothing to save and names the saved revision; on with an edit; off again once the edit is undone", () => {
    const t = mount(agent(), "context");
    expect(t.saveButton().textContent).toBe("Saved · rev 2");
    expect(t.saveButton().disabled).toBe(true);
    t.type("#agent-instructions", "Do it twice.");
    expect(t.saveButton().textContent).toBe("Save revision");
    expect(t.saveButton().disabled).toBe(false);
    t.type("#agent-instructions", "Do it.");
    expect(t.saveButton().disabled).toBe(true);
  });

  it("is off again once a saved setting the form sets only on a change (approvals) is changed and set back", () => {
    const t = mount(agent({ definition: { ...agent().definition, approvals: "never" } }), "tools");
    const radio = (v: string) => t.host.querySelector<HTMLInputElement>(`fieldset[aria-label="Tool approvals"] input[type="radio"][value="${v}"]`)!;
    act(() => { radio("ask").click(); });
    expect(t.saveButton().disabled).toBe(false);
    act(() => { radio("never").click(); });
    expect(t.saveButton().textContent).toBe("Saved · rev 2");
    expect(t.saveButton().disabled).toBe(true);
  });

  it("is off again after a save, the form as saved", async () => {
    const t = mount(agent());
    await t.pick("claude-agent");
    await t.save();
    expect(t.saveButton().disabled).toBe(true);
    expect(t.notice()).toBeNull();
  });

  it("on a new agent, says under Create what it still needs", () => {
    const t = mount(null, "context");
    expect(t.host.textContent).toContain("Give the agent a name to create it.");
    expect(t.saveButton().disabled).toBe(true);
    t.type("#agent-name", "lead-scorer");
    expect(t.host.textContent).not.toContain("Give the agent a name to create it.");
  });
});

describe("AgentEditor: the save warnings name the step, not a raw field", () => {
  it("links each line to the step its field is on, the field on hover", () => {
    const t = mount(agent({ definition: { ...agent().definition, harness: "claude-agent", tools: ["read", "ask_person"] }, warnings: [{ field: "definition.tools[1]", reason: "not_set_up_here", message: "ask_person runs on pi here; on claude-agent it is not bound yet." }] }));
    const banner = t.host.querySelector('[aria-label="Save warnings"]')!;
    const link = [...banner.querySelectorAll("button")].find((b) => b.textContent === "Tools")!;
    expect(link.getAttribute("title")).toBe("definition.tools[1]");
    expect([...banner.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Tools ask_person runs on pi here; on claude-agent it is not bound yet."]);
    act(() => { link.click(); });
    expect(t.host.querySelector('input[type="checkbox"][value="ask_person"]')).not.toBeNull();
  });
});

describe("Settings → Tools: a harness this server can't run", () => {
  it("is greyed out as not offered here, the server's reason on hover", () => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const choice = { name: "web_search", provider: "exa", default_provider: "exa", providers: ["exa"], resolves: { pi: "native", "claude-agent": "native", codex: "native", opencode: "exa-keyless" } } as never;
    act(() => root!.render(createElement(PerHarness, { choice, harnesses: [{ id: "pi", available: true }, { id: "codex", available: false, reason: "codex needs OPENAI_API_KEY." }] })));
    const lines = [...host.querySelectorAll("span")];
    const codex = lines.find((l) => l.textContent?.startsWith("codex:"))!;
    expect(codex.textContent).toBe("codex: not offered here");
    expect(codex.getAttribute("title")).toBe("codex needs OPENAI_API_KEY.");
    expect(lines.find((l) => l.textContent?.startsWith("pi:"))!.textContent).not.toContain("not offered");
  });
});

// Review findings on the held tools and the Save flag: a place off the box takes its tools off the held ones too; a save
// keeps a switch made while it was under way; a cap or a workflow written another way is no change.
describe("AgentEditor: what a switch holds, and what counts as a change", () => {
  const boxed = { ...caps, tools: toolOffers([{ name: "read", available: true, harnesses: ALL }, { name: "bash", available: true, sandbox_only: true, harnesses: ["pi"] }]),
    places: placesOf({ places: { modes: ["runner", "sandbox"], default_place: { mode: "runner" }, boxes: [{ id: "docker", available: true }] } }) };
  // Mode 2: GET /v2/computers serves the no-computer choice's run shell as the runner's own ("local"), which runs bash.
  it("Mode 2: bash held by a switch to Claude is ticked again on Pi after a move to no computer, whose shell runs it", async () => {
    const computers = [
      { kind: "none", offered: true, groups: [], tools: ["read", "bash"], settings: [], record: { available: false, why: "fixture: no computer" }, providers: [], shell: "local" },
      { kind: "sandbox", offered: true, groups: ["exec"], tools: ["read", "bash"], settings: [], record: { available: false, why: "fixture: no screen" }, providers: [{ id: "modal", name: "modal", secrets: [], required: [], ready: true, metered: false, shell: "computer" }] },
    ] as unknown as EditorCaps["computers"];
    const t = mountWith(agent({ definition: { version: 1, name: "boxed", instructions: "Do it.", harness: "pi", skills: [], tools: ["read", "bash"], computers: [{ kind: "sandbox", provider: "modal" }] } }), { ...boxed, computers });
    await pickOption(picker(t.host, "Runtime")!, "claude-agent");
    t.step("Computer");
    t.click('input[name="computer-kind"][value="none"]');
    t.step("Model & runtime");
    await pickOption(picker(t.host, "Runtime")!, "pi");
    t.step("Tools");
    expect(t.host.querySelector<HTMLInputElement>('input[value="bash"]')!.checked).toBe(true);
  });
  function mountWith(a: Agent, c: EditorCaps, onSave: (f: Record<string, unknown>) => Promise<null> = async () => null) {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(AgentEditor, { agent: a, revisions, caps: c, step: "settings", onSave } as never)));
    const click = (sel: string) => act(() => { host.querySelector<HTMLElement>(sel)!.click(); });
    const step = (label: string) => act(() => { [...host.querySelectorAll<HTMLButtonElement>('ol button, nav[aria-label="Agent settings sections"] ul button')].find((b) => b.textContent?.includes(label))!.click(); });
    const saveButton = () => [...host.querySelectorAll("button")].find((b) => /^(Save revision|Saving…|Saved)/.test(b.textContent?.trim() ?? ""))!;
    const type = (sel: string, value: string) => act(() => {
      const el = host.querySelector(sel) as HTMLTextAreaElement | HTMLInputElement;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return { host, click, step, saveButton, type };
  }

  it("bash held by a switch to Claude is not ticked again on Pi once the place moved to the runner", async () => {
    const t = mountWith(agent({ definition: { version: 1, name: "boxed", instructions: "Do it.", harness: "pi", skills: [], tools: ["read", "bash"], place: { mode: "sandbox", box: "docker" } } }), boxed);
    await pickOption(picker(t.host, "Runtime")!, "claude-agent");
    t.step("Computer");
    t.click('input[name="place"][value="runner"]');
    t.step("Model & runtime");
    await pickOption(picker(t.host, "Runtime")!, "pi");
    t.step("Tools");
    expect(t.host.querySelector<HTMLInputElement>('input[value="bash"]')?.checked ?? false).toBe(false);
  });

  it("a switch made while a save is under way keeps what it holds: back on Pi, ask_person is ticked again", async () => {
    let answer: (v: null) => void = () => {};
    const t = mountWith(agent(), caps, () => new Promise<null>((r) => { answer = r; }));
    t.step("General");
    t.type("#agent-instructions", "Do it now.");
    await act(async () => { t.saveButton().click(); });
    t.step("Model & runtime");
    await pickOption(picker(t.host, "Runtime")!, "claude-agent");
    await act(async () => { answer(null); });
    await pickOption(picker(t.host, "Runtime")!, "pi");
    t.step("Tools");
    expect(t.host.querySelector<HTMLInputElement>('input[value="ask_person"]')!.checked).toBe(true);
  });

  it("a cap written another way (2.50 for 2.5) or a workflow reformatted is no change: Save stays off", () => {
    const capped = mountWith(agent({ definition: { ...agent().definition, max_cost_usd: 2.5 } }), caps);
    capped.type("#agent-max-cost", "2.50");
    expect(capped.saveButton().disabled).toBe(true);
    capped.type("#agent-max-cost", "3");
    expect(capped.saveButton().disabled).toBe(false);
    act(() => root?.unmount());
    const wf = { version: 1, root: { node: "chain", steps: [] } };
    const flow = mountWith({ ...agent(), kind: "workflow", definition: { version: 1, name: "Flow", skills: [], tools: [], workflow: wf } }, caps);
    flow.step("Workflow");
    expect(flow.host.querySelector("textarea"), "the workflow's JSON").toBeTruthy();
    // The saved workflow, written on one line instead of the editor's indented form.
    flow.type("textarea", JSON.stringify(wf));
    expect(flow.saveButton().disabled).toBe(true);
    flow.type("textarea", JSON.stringify({ ...wf, version: 2 }));
    expect(flow.saveButton().disabled).toBe(false);
  });
});
