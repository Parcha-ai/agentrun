import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Playground } from "./Playground";
import { agentFixture } from "@/fixtures";
import { optionsOf, pick, picker, valueOf, wordsOf } from "@/test/picker";

// The Playground's Agent and Revision fields are the console's picker, not native <select>s, which a phone opens
// detached from the field: each opens its list right under itself (anchored "bottom start"; the walk measures the real
// box at 390×844 and 844×390), and is driven by the keyboard as a listbox is. jsdom has no layout, so here the list's
// anchored placement is read from its data-anchor, which starts "bottom" when it opens below its field.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => {
  // The picker's positioning watches its field's size; jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const base = agentFixture("invoice-checker");
const other = { ...base, agent_id: "second", definition: { ...base.definition, name: "Second agent" } };
const REVISIONS = [{ revision: "rv2", version: 2, current: true, note: null }, { revision: "rv1", version: 1, current: false, note: "first cut" }];
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const key = async (el: Element, k: string) => { await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); }); await settle(); };

function open(onAgent?: (id: string) => void) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(Playground, { agents: [base, other], revisions: REVISIONS, efforts: [], origin: "http://serve.test", agentId: base.agent_id, onAgent })));
  const field = (label: string) => host.querySelector(`button[aria-haspopup="listbox"][aria-label="${label}"]`) as HTMLButtonElement | null;
  return { host, field };
}

describe("Playground's Agent and Revision pickers", () => {
  it("are listbox pickers, not native selects", () => {
    const t = open();
    expect(t.host.querySelector("select")).toBeNull();
    expect(wordsOf(t.field("Agent"))).toBe(base.definition.name);
    expect(t.field("Revision")?.textContent).toContain("The current revision");
  });

  // A width of its own (14rem) cut a long agent's name short beside an empty row. The field is sized by its words
  // instead: it holds every agent's name, hidden, so it is as wide as the longest and keeps that width whichever is
  // picked. jsdom lays nothing out, so this holds what the width comes from; the browser's measure is the e2e flow
  // playground-agent-width.
  it("the Agent picker is as wide as its longest agent's name, with no width of its own", () => {
    const field = open().field("Agent")!;
    expect([...field.querySelectorAll("[data-picker-sizer]")].map((n) => n.textContent)).toEqual([base.definition.name, "Second agent"]);
    expect(field.className.split(/\s+/).filter((c) => c.startsWith("w-"))).toEqual([]);
    expect(wordsOf(field)).toBe(base.definition.name);
  });

  it("the Agent picker opens its list under the field, and the keyboard picks: ArrowDown, Enter", async () => {
    const picked: string[] = [];
    const t = open((id) => picked.push(id));
    await act(async () => { t.field("Agent")!.click(); });
    await settle();
    const list = document.querySelector('[role="listbox"]')!;
    expect(list, "the list opens").not.toBeNull();
    expect(list.getAttribute("data-anchor")).toMatch(/^bottom/);
    expect([...list.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual([base.definition.name, "Second agent"]);
    await key(list, "ArrowDown");
    await key(list, "Enter");
    expect(picked).toEqual(["second"]);
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(wordsOf(t.field("Agent"))).toBe("Second agent");
    expect(t.host.textContent).toContain("/v2/agents/second/runs");
  });

  it("the Revision picker lists the current revision first and each revision, and the one picked goes in the request", async () => {
    const t = open();
    await act(async () => { t.field("Revision")!.click(); });
    await settle();
    const list = document.querySelector('[role="listbox"]')!;
    expect(list.getAttribute("data-anchor")).toMatch(/^bottom/);
    expect([...list.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual(["The current revision", "rev 2 (current)", "rev 1: first cut"]);
    await key(list, "End");
    await key(list, "Enter");
    expect(t.field("Revision")?.textContent).toContain("rev 1: first cut");
    // The request is built once it has its input.
    await act(async () => { const ta = t.host.querySelector("textarea")!; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "Check it."); ta.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(t.host.textContent).toContain('"revision":"rv1"');
  });

  it("offers the server's global effort choices for a workflow in Playground", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(Playground, {
      agents: [agentFixture("lead-scorer")], efforts: ["low", "high"], origin: "http://serve.test",
      effortHarnesses: [{ id: "pi", effort_levels: ["low"] }],
    })));
    expect((await optionsOf(picker(host, "Effort")!)).map(o => o.value)).toEqual(["", "low", "high"]);
  });

  it("uses each revision's model and drops an incompatible effort from the request", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const agent = { ...base, definition: { ...base.definition, harness: "pi", model: "custom/new" } };
    const revisions = [REVISIONS[0], { ...REVISIONS[1], definition: { harness: "pi", model: "custom/old" } }];
    const sent: unknown[] = [];
    act(() => root!.render(createElement(Playground, {
      agents: [agent], revisions, efforts: ["medium"], origin: "http://serve.test",
      effortHarnesses: [{ id: "pi", effort_levels: ["low"], model_effort_levels: { "custom/new": ["xhigh"], "custom/old": ["high"] } }],
      onSend: async (_, body) => { sent.push(body); return { status: 200, ms: 1, body: {} }; },
    })));
    const field = () => picker(host, "Effort")!;
    const text = host.querySelector("textarea")!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(text, "Check it."); text.dispatchEvent(new Event("input", { bubbles: true })); });
    expect((await optionsOf(field())).map(o => o.value)).toEqual(["", "xhigh"]);
    await pick(field(), "xhigh");
    await pick(picker(host, "Revision")!, "rv1");
    expect(valueOf(field())).toBe("");
    expect((await optionsOf(field())).map(o => o.value)).toEqual(["", "high"]);
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Send request")!.click());
    expect(sent).toEqual([{ input: { content: "Check it." }, revision: "rv1" }]);
    await pick(picker(host, "Revision")!, "rv2");
    expect((await optionsOf(field())).map(o => o.value)).toEqual([""]);
  });

  it("Esc closes the list and leaves the value as it was", async () => {
    const picked: string[] = [];
    const t = open((id) => picked.push(id));
    await act(async () => { t.field("Agent")!.click(); });
    await settle();
    await key(document.querySelector('[role="listbox"]')!, "Escape");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(picked).toEqual([]);
    expect(wordsOf(t.field("Agent"))).toBe(base.definition.name);
  });

  it("with no agents, shows the way to create one in place of the picker and the form", () => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(Playground, { agents: [], revisions: [], efforts: [], origin: "http://serve.test" })));
    // No picker over an empty list, and no form that cannot send.
    expect(host.querySelector('button[aria-haspopup="listbox"]')).toBeNull();
    expect(host.querySelector("textarea")).toBeNull();
    expect([...host.querySelectorAll("button")].some((b) => /send request/i.test(b.textContent ?? ""))).toBe(false);
    const request = host.querySelector('section[aria-label="Request"]')!;
    expect(request.querySelector("h2")?.textContent).toBe("Start a run");
    expect(request.querySelector('a[href="#/agents/new"]')?.textContent).toBe("Create an agent");
    expect(request.querySelector('a[href="#/templates"]')?.textContent).toBe("Browse templates");
    // The request's fields are still named, read-only.
    expect([...request.querySelectorAll("dt")].map((d) => d.textContent)).toEqual(["input.content", "file_ids", "revision", "effort", "max_cost_usd", "repo"]);
    // The sample names the placeholder, never a path with an empty segment.
    expect(host.textContent).toContain("/v2/agents/{agent_id}/runs");
    expect(host.textContent).not.toContain("/agents//runs");
  });
});

describe("Playground's fields and switches, to a screen reader", () => {
  it("names each field by its label, and leaves the page's one heading to the page around it", () => {
    const t = open();
    expect(t.host.querySelector("h1")).toBeNull();
    for (const [id, name] of [["playground-input", "input.content"], ["playground-repo", "repo"], ["playground-cap", "max_cost_usd"]]) {
      const field = t.host.querySelector(`#${id}`) as HTMLInputElement | null;
      expect(field, id).not.toBeNull();
      expect([...(field!.labels ?? [])].map((l) => l.textContent), id).toEqual([name]);
    }
    // A field of several controls is a group named by the same words.
    const effort = [...t.host.querySelectorAll('[role="group"][aria-labelledby]')].map((g) => document.getElementById(g.getAttribute("aria-labelledby")!)?.textContent);
    expect(effort).toEqual(expect.arrayContaining(["file_ids", "revision", "effort"]));
  });

  it("says which view is on, and moves it", () => {
    const t = open();
    const pressed = (name: string) => [...t.host.querySelectorAll("button")].find((b) => b.textContent === name)!;
    expect(pressed("Form").getAttribute("aria-pressed")).toBe("true");
    expect(pressed("JSON").getAttribute("aria-pressed")).toBe("false");
    expect(pressed("cURL").getAttribute("aria-pressed")).toBe("true");
    act(() => pressed("JSON").click());
    expect(pressed("JSON").getAttribute("aria-pressed")).toBe("true");
    expect(pressed("Form").getAttribute("aria-pressed")).toBe("false");
  });
});
