import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentEditor } from "./AgentEditor";
import { PerHarness, ToolTable, toolRows } from "./ToolSettings";
import type { Agent, AgentFields } from "@/lib/agentForm";
import { SERVED_AGENT } from "@/test/agent";
import { providerHelp, providerLabel, toolChoices } from "@/lib/toolSettings";
import { optionsOf, pick, picker, valueOf } from "@/test/picker";

// The browser's providers (serve's tool-plane.ts PROVIDERS.browser: auto, browserbase, kernel, chrome) read as the
// browser's, not through the labels web_search and web_fetch share: there "kernel" is the guarded fetch and "auto" the
// search rule. Settings → Tools and an agent's editor both show them in the same table.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const SEARCH = { name: "web_search", providers: ["auto", "native", "exa-keyless", "parallel", "off"], provider: "auto", default_provider: "auto", available: true, resolves: { pi: "exa-keyless" } };
const FETCH = { name: "web_fetch", providers: ["kernel", "parallel"], provider: "kernel", default_provider: "kernel", available: true, resolves: { pi: "kernel" } };
const BROWSER = { name: "browser", providers: ["auto", "browserbase", "kernel", "chrome"], provider: "auto", default_provider: "auto", available: true, resolves: { pi: "kernel", "claude-agent": "kernel", codex: "kernel", opencode: "kernel" } };
const choices = toolChoices([SEARCH, FETCH, BROWSER]);
const AUTO = "Auto (Browserbase where its key is saved, else Kernel)";

describe("the browser's provider names and help", () => {
  it("names each browser provider as the browser's", () => {
    expect(["auto", "browserbase", "kernel", "chrome"].map((p) => providerLabel(p, "browser"))).toEqual([AUTO, "Browserbase", "Kernel", "Local Chrome"]);
  });

  it("explains each in a line of its own, none borrowed from search or fetch", () => {
    const help = ["auto", "browserbase", "kernel", "chrome"].map((p) => providerHelp(p, "browser"));
    expect(help.every(Boolean)).toBe(true);
    expect(new Set(help).size).toBe(4);
    expect(help).not.toContain(providerHelp("kernel", "web_fetch"));
    expect(help).not.toContain(providerHelp("auto", "web_search"));
    expect(providerHelp("kernel", "browser")).toMatch(/Kernel/);
    expect(providerHelp("browserbase", "browser")).toMatch(/Browserbase/);
  });

  it("leaves search's and fetch's names and help their own", () => {
    expect(["auto", "native", "firecrawl-keyless", "exa-keyless", "parallel"].map((p) => providerLabel(p, "web_search"))).toEqual(["auto", "native", "Firecrawl keyless", "Exa keyless", "Parallel"]);
    expect(["auto", "firecrawl-keyless", "kernel", "parallel"].map((p) => providerLabel(p, "web_fetch"))).toEqual(["auto", "Firecrawl keyless", "kernel fetch", "Parallel"]);
    expect(providerHelp("kernel", "web_fetch")).toBe("This server's own fetch, guarded against private addresses.");
    // auto's order as the server resolves it (tool-plane.ts DEFAULT_WEB_ORDER): Firecrawl on the run's own key, else
    // keyless Firecrawl, then Parallel on the server's key, then keyless Exa (web_search) or this server's own fetch
    // (web_fetch), on every harness; the harness's or provider's own search only as native. Parallel is named, so a
    // person with its key knows auto uses it. The resolution `firecrawl` is that order, shown as Firecrawl.
    expect(providerHelp("auto", "web_search")).toBe("Firecrawl on the run's own Firecrawl key (its owner's account pays), else keyless Firecrawl; then Parallel where this server holds its key; keyless Exa last. The harness's own search, or the model provider's hosted one, only as native.");
    expect(providerHelp("auto", "web_fetch")).toBe("Firecrawl on the run's own Firecrawl key, else keyless Firecrawl, each sent each URL read; then Parallel where this server holds its key; this server's own fetch last.");
    expect(providerLabel("firecrawl", "web_search")).toBe("Firecrawl");
    // A caller that names no tool reads the shared names, as before.
    expect(providerLabel("kernel")).toBe("kernel fetch");
  });
});

describe("Settings → Tools, the browser row", () => {
  function table() {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(ToolTable, { label: "This server's tool providers", rows: toolRows(choices, []), settings: {}, fallbackOf: (t) => t.default_provider, resolvesOf: (t) => createElement(PerHarness, { choice: t }), issues: {}, onEdit: () => {} })));
    const row = (tool: string) => host.querySelector<HTMLTableRowElement>(`tr[data-tool="${tool}"]`)!;
    return { row, options: async (tool: string) => (await optionsOf(picker(row(tool), `${tool} provider`)!)).map((o) => o.text) };
  }

  it("offers the browser's choices by name, explains the one picked, and says what it resolves to as the browser's", async () => {
    const t = table();
    expect(await t.options("browser")).toEqual([`${AUTO} (default)`, "Browserbase", "Kernel", "Local Chrome"]);
    expect(t.row("browser").textContent).toContain(providerHelp("auto", "browser")!);
    expect(t.row("browser").textContent).toContain("pi: Kernel");
    expect(t.row("browser").textContent).not.toContain("kernel fetch");
  });

  it("search's and fetch's rows read as they did", async () => {
    const t = table();
    expect(await t.options("web_search")).toEqual(["auto (default)", "native", "Exa keyless", "Parallel", "off"]);
    expect(await t.options("web_fetch")).toEqual(["kernel fetch (default)", "Parallel"]);
    expect(t.row("web_fetch").textContent).toContain("pi: kernel fetch");
  });
});

describe("an agent's browser pick in its editor", () => {
  const caps = { harnesses: [{ id: "pi", available: true }], tools: [{ name: "read", available: true, harnesses: ["pi", "claude-agent", "codex", "opencode"] }, { name: "browser", available: true, harnesses: ["pi"] }], thinking: ["low"] };
  const agentWith = (provider?: NonNullable<NonNullable<Agent["definition"]["tool_settings"]>["browser"]>["provider"]): Agent => ({
    ...SERVED_AGENT, agent_id: "browsing", kind: "agentic", revision: "r1", revisions: 1, archived_at: null,
    definition: { version: 1, name: "Browsing", instructions: "Look.", harness: "pi", skills: [], tools: ["read", "browser"], ...(provider ? { tool_settings: { browser: { provider } } } : {}) },
    tools: [{ name: "read", permission: "allow" as const, permission_from: "default" as const, default_permission: "allow" as const, permissions: ["allow" as const, "ask" as const, "deny" as const] }, { name: "browser", permission: "allow" as const, permission_from: "default" as const, default_permission: "allow" as const, permissions: ["allow" as const, "ask" as const, "deny" as const], provider: provider ?? "auto", provider_from: provider ? "agent" : "server", default_provider: "auto", resolved: provider === "browserbase" ? "browserbase" : "kernel" }],
  });
  async function open(agent: Agent) {
    const saves: AgentFields[] = [];
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(AgentEditor, { agent, caps, providerChoices: choices, step: "tools", onSave: async (fields: AgentFields) => { saves.push(fields); return null; } })));
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const select = () => host.querySelector<HTMLButtonElement>('section[aria-label="Tool settings"] tr[data-tool="browser"] button[aria-haspopup=listbox][aria-label="browser provider"]')!;
    return { host, saves, select };
  }

  it("shows the agent's saved pick, by the browser's names", async () => {
    const page = await open(agentWith("kernel"));
    expect(valueOf(page.select())).toBe("kernel");
    expect((await optionsOf(page.select())).map((o) => o.text)).toEqual([`${AUTO} (default)`, "Browserbase", "Kernel", "Local Chrome"]);
  });

  it("saves a new pick in tool_settings.browser, and a re-read shows it", async () => {
    const page = await open(agentWith("kernel"));
    await pick(page.select(), "browserbase");
    const save = [...page.host.querySelectorAll("button")].find((b) => /^Save/.test((b.textContent ?? "").trim()))!;
    await act(async () => { save.click(); });
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(page.saves.at(-1)?.tool_settings).toEqual({ browser: { provider: "browserbase" } });
    act(() => root?.unmount()); document.body.innerHTML = "";
    const again = await open(agentWith("browserbase"));
    expect(valueOf(again.select())).toBe("browserbase");
  });
});
