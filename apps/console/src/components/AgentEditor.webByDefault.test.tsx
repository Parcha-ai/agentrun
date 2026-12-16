import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentEditor } from "./AgentEditor";
import { type Agent, type AgentFields, type SaveProblem, toolOffers } from "@/lib/agentForm";
import { SERVED_AGENT } from "@/test/agent";

// An agent saved naming no web tool still gets web_search and web_fetch at each run (capabilities' by_default), so its
// Tools list shows them ticked, unticking one saves a deny, and a save that leaves them ticked names neither. One the
// agent denies shows unticked, and the "can't reach the web" note shows only when no web tool is ticked.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const offers = toolOffers([
  { name: "read", available: true, harnesses: ["pi"] },
  { name: "web_search", available: true, by_default: true, harnesses: ["pi"] },
  { name: "web_fetch", available: true, by_default: true, harnesses: ["pi"] },
]);
const caps = { harnesses: [{ id: "pi", available: true }], tools: offers, thinking: ["low"] };
const GATE = { permission: "allow" as const, permission_from: "default" as const, default_permission: "allow" as const, permissions: ["allow" as const, "ask" as const, "deny" as const] };
const agentWith = (toolSettings?: Agent["definition"]["tool_settings"]): Agent => ({
  ...SERVED_AGENT, agent_id: "reader", kind: "agentic", revision: "r1", revisions: 1, archived_at: null,
  definition: { version: 1, name: "Reader", instructions: "Read it.", harness: "pi", skills: [], tools: ["read"], ...(toolSettings ? { tool_settings: toolSettings } : {}) },
  tools: [{ name: "read", ...GATE }],
});

function mount(agent: Agent, extra: Record<string, unknown> = {}) {
  let saved: AgentFields | undefined;
  const onSave = async (fields: AgentFields): Promise<SaveProblem | null> => { saved = fields; return null; };
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(AgentEditor, { agent, caps, step: "tools", onSave, ...extra } as never)));
  const box = (name: string) => host.querySelector(`input[type="checkbox"][value="${name}"]`) as HTMLInputElement;
  const click = (name: string) => act(() => { box(name).click(); });
  const save = async () => { await act(async () => { [...host.querySelectorAll("button")].find((b) => /^Save revision$/.test(b.textContent?.trim() ?? ""))!.click(); }); return saved; };
  return { host, box, click, save };
}

describe("AgentEditor, the web tools an agent gets without naming them", () => {
  it("shows them ticked, and no note that the agent can't reach the web", () => {
    const { host, box } = mount(agentWith());
    expect(box("read").checked).toBe(true);
    expect(box("web_search").checked).toBe(true);
    expect(box("web_fetch").checked).toBe(true);
    expect(host.textContent).not.toContain("can't reach the web");
  });

  it("their settings rows show beside the named tools, so a default's provider or approval can be set without naming it", () => {
    const served = agentWith();
    const { host } = mount({ ...served, tools: [...(served.tools ?? []), { name: "web_search", ...GATE }, { name: "web_fetch", ...GATE }] });
    const rows = [...host.querySelectorAll('section[aria-label="Tool settings"] tr[data-tool]')].map((row) => row.getAttribute("data-tool"));
    expect(rows).toEqual(expect.arrayContaining(["read", "web_search", "web_fetch"]));
  });

  it("unticked, one is saved denied and never named", async () => {
    const form = mount(agentWith());
    form.click("web_search");
    const saved = await form.save();
    expect(saved?.tools).toEqual(["read"]);
    expect(saved?.tool_settings).toEqual({ web_search: { permission: "deny" } });
  });

  it("one the agent denies shows unticked; with both denied the note says it can't reach the web", () => {
    const one = mount(agentWith({ web_fetch: { permission: "deny" } }));
    expect(one.box("web_search").checked).toBe(true);
    expect(one.box("web_fetch").checked).toBe(false);
    expect(one.host.textContent).not.toContain("can't reach the web");
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const both = mount(agentWith({ web_fetch: { permission: "deny" }, web_search: { permission: "deny" } }));
    expect(both.host.textContent).toContain("can't reach the web");
  });

  it("a Monid grant that does one's work leaves it unticked, as its run goes without it; the other stays ticked", () => {
    const form = mount({ ...agentWith(), definition: { ...agentWith().definition, tools: ["read", "monid:exa/agent/runs"] } });
    expect(form.box("web_search").checked).toBe(false);
    expect(form.box("web_fetch").checked).toBe(true);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    // Both displaced by a whole search provider: the agent still reaches the web, through Monid.
    const both = mount({ ...agentWith(), definition: { ...agentWith().definition, tools: ["read", "monid:exa/*"] } });
    expect(both.box("web_search").checked).toBe(false);
    expect(both.box("web_fetch").checked).toBe(false);
    expect(both.host.textContent).not.toContain("can't reach the web");
  });

  it("unticked by the agent's own off pick, its card stays tickable and its settings row stays; ticked again, the off is cleared", async () => {
    const providerChoices = [{ name: "web_search", providers: ["auto", "firecrawl-keyless", "off"], provider: "auto", default_provider: "auto", resolves: {}, available: true }];
    const served = agentWith({ web_search: { provider: "off" } });
    const form = mount({ ...served, tools: [...(served.tools ?? []), { name: "web_search", ...GATE }, { name: "web_fetch", ...GATE }] }, { providerChoices });
    expect(form.box("web_search").checked).toBe(false);
    expect(form.box("web_search").disabled).toBe(false);
    const rows = [...form.host.querySelectorAll('section[aria-label="Tool settings"] tr[data-tool]')].map((row) => row.getAttribute("data-tool"));
    expect(rows).toContain("web_search");
    form.click("web_search");
    expect(form.box("web_search").checked).toBe(true);
    const saved = await form.save();
    expect(saved?.tool_settings?.web_search).toBeUndefined();
  });

  it("ticked again after a deny, it is saved with the deny cleared", async () => {
    const form = mount(agentWith({ web_fetch: { permission: "deny" } }));
    form.click("web_fetch");
    const saved = await form.save();
    expect(saved?.tools).toEqual(["read", "web_fetch"]);
    expect(saved?.tool_settings?.web_fetch).toBeUndefined();
  });
});
