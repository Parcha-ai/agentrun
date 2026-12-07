import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, route, runsHash } from "./App";
import { ANALYTICS } from "@/components/AgentAnalytics.sample";
import { agentHash } from "@/components/AgentPage";
import { agentsList, recorded } from "@/fixtures";
import type { Agent } from "@/lib/agentForm";
import { runLabel } from "@/lib/format";
import { queryPlaygroundHref } from "@/lib/playgroundRoutes";
import type { Run, TimelinePage } from "@/lib/v2";
import { servedKey } from "@/test/keys";
import { pick, wordsOf } from "@/test/picker";

/** Lets the page's stubbed fetches and renders run until `ok`, by turns of the event loop, never by the clock: a slow
 *  machine takes longer per turn, not more turns. Fails if `ok` never holds. */
async function until(ok: () => boolean, turns = 200) {
  for (let i = 0; i < turns && !ok(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(ok()).toBe(true);
}

// Mission Control is the first page: the bare address and the old start page's both open it, so no link dead-ends.
describe("route", () => {
  it("opens Learning Dojo without changing per-agent learning links", () => {
    expect(route("#/dojo")).toEqual({ section: "dojo" });
    expect(route("#/agents/researcher/learning")).toEqual({ section: "agents", agent: "researcher", tab: "learning" });
  });
  it("opens Mission Control for the bare address and the old start page", () => {
    for (const h of ["", "#", "#/", "#/start"]) expect(route(h).section, h).toBe("mission");
  });
  it("still opens the runs list, a run, and an agent's runs at their own addresses", () => {
    expect(route("#/runs")).toEqual({ section: "runs" });
    expect(route("#/runs/r1")).toEqual({ section: "runs", run: "r1" });
    expect(route("#/runs?agent=calc")).toEqual({ section: "runs", runsOf: "calc" });
  });
  it("opens a race by its label under Runs", () => {
    expect(route("#/races/bench-1")).toEqual({ section: "runs", race: "bench-1" });
    expect(route("#/races/fix%20the%20test")).toEqual({ section: "runs", race: "fix the test" });
  });
  it("opens the form that starts a race under Runs, never a race labeled new", () => {
    expect(route("#/races/new")).toEqual({ section: "runs", newRace: true });
  });
  it("keeps the selected agent in a Playground link", () => {
    expect(route("#/playground?agent=agent%20two")).toEqual({ section: "playground", playgroundAgent: "agent two" });
    expect(route("#/playground")).toEqual({ section: "playground" });
  });
  it("keeps creation and editing requests separate from starting a run", () => {
    expect(route("#/playground?operation=create-agent&draft=%7B%7D")).toEqual({ section: "playground", operation: "create-agent", draft: "{}" });
    expect(route("#/playground?operation=edit-agent&agent=agent%20two")).toEqual({ section: "playground", operation: "edit-agent", playgroundAgent: "agent two" });
  });
  it("keeps the scope of a read-only query playground link", () => {
    expect(route("#/playground?operation=list-runs&agent=agent%20two&status=failed&archived=true")).toEqual({ section: "playground", operation: "list-runs", playgroundAgent: "agent two", status: "failed", archived: true });
  });
  it("keeps the runs list's source in a Query playground link, as in the runs address", () => {
    expect(queryPlaygroundHref(undefined, { source: "claude-code", status: "failed" })).toBe("#/playground?operation=list-runs&status=failed&source=claude-code");
    expect(queryPlaygroundHref("calc", { source: "claude-code" })).toBe("#/playground?operation=list-runs&agent=calc");
    expect(route("#/playground?operation=list-runs&source=claude-code")).toEqual({ section: "playground", operation: "list-runs", source: "claude-code" });
    expect(route("#/playground?operation=list-runs&agent=calc&source=codex")).toEqual({ section: "playground", operation: "list-runs", playgroundAgent: "calc" });
    expect(route("#/playground?operation=list-runs&source=Bad%20Name")).toEqual({ section: "playground", operation: "list-runs" });
  });
  it("opens the triggers list, a new schedule, a new webhook, one trigger, and a schedule's editor at their own addresses", () => {
    expect(route("#/triggers")).toEqual({ section: "triggers" });
    expect(route("#/triggers/new")).toEqual({ section: "triggers", trigger: null, kind: "schedule" });
    expect(route("#/triggers/new-webhook")).toEqual({ section: "triggers", trigger: null, kind: "webhook" });
    expect(route("#/triggers/new-github")).toEqual({ section: "triggers", trigger: null, kind: "github" });
    expect(route("#/triggers/new-feed")).toEqual({ section: "triggers", trigger: null, kind: "feed" });
    expect(route("#/triggers/new-email")).toEqual({ section: "triggers", trigger: null, kind: "email" });
    expect(route("#/triggers/trg_1")).toEqual({ section: "triggers", trigger: "trg_1" });
    expect(route("#/triggers/trg_1/edit")).toEqual({ section: "triggers", trigger: "trg_1", edit: true });
  });
  it("opens Settings → API Keys at its own address, and at #/settings", () => {
    expect(route("#/settings/keys")).toEqual({ section: "settings", settings: "keys" });
    expect(route("#/settings/harness-keys")).toEqual({ section: "settings", settings: "harness-keys" });
    expect(route("#/settings/api-keys")).toEqual({ section: "settings", settings: "api-keys" });
    expect(route("#/settings")).toEqual({ section: "settings", settings: "keys" });
    expect(route("#/settings/webhook")).toEqual({ section: "settings", settings: "webhook" });
    expect(route("#/settings/email")).toEqual({ section: "settings", settings: "email" });
  });
  it("reads the runs list's filters from the address and writes them back the same way, so a reload keeps them", () => {
    expect(route("#/runs?status=failed")).toEqual({ section: "runs", status: "failed" });
    expect(route("#/runs?agent=calc&status=input_required&archived=true")).toEqual({ section: "runs", runsOf: "calc", status: "input_required", archived: true });
    expect(route("#/runs?status=sleeping&archived=yes")).toEqual({ section: "runs" });
    expect(runsHash({ runsOf: "calc", status: "failed", archived: true })).toBe("#/runs?agent=calc&status=failed&archived=true");
    for (const f of [{}, { status: "failed" as const }, { archived: true }, { runsOf: "c a", status: "completed" as const, archived: true }]) expect(route(runsHash(f))).toEqual({ section: "runs", ...f });
  });
  it("keeps the runs list's source in the address: the runs imported from one source, or live; an agent's list has none, a bad name is dropped", () => {
    expect(route("#/runs?source=claude-code")).toEqual({ section: "runs", source: "claude-code" });
    expect(route("#/runs?source=live&status=failed")).toEqual({ section: "runs", status: "failed", source: "live" });
    expect(route("#/runs?agent=calc&source=codex")).toEqual({ section: "runs", runsOf: "calc" });
    expect(route("#/runs?source=Claude%20Code")).toEqual({ section: "runs" });
    expect(runsHash({ status: "failed", source: "codex" })).toBe("#/runs?status=failed&source=codex");
    expect(runsHash({ runsOf: "calc", source: "codex" })).toBe("#/runs?agent=calc");
    expect(route(runsHash({ source: "pi", archived: true }))).toEqual({ section: "runs", archived: true, source: "pi" });
  });
  it("keeps the runs list's window and model in the address, as GET /v2/runs takes them: a date or a zoneless time is this browser's local time, made an instant; an agent's list has none", () => {
    const from = "2026-11-01T00:00:00.000Z", to = "2026-11-02T00:00:00.000Z";
    expect(route(`#/runs?from=${from}&to=${to}&model=anthropic%2Fclaude-sonnet-5`)).toEqual({ section: "runs", from, to, model: "anthropic/claude-sonnet-5" });
    expect(route(`#/runs?from=${encodeURIComponent("2026-11-01T01:00:00+01:00")}`)).toEqual({ section: "runs", from });
    expect(route("#/runs?from=2026-11-01&to=2026-11-02T09:30")).toEqual({ section: "runs", from: new Date(2026, 10, 1).toISOString(), to: new Date(2026, 10, 2, 9, 30).toISOString() });
    expect(route("#/runs?from=yesterday&to=2026-13-01&model=")).toEqual({ section: "runs" });
    expect(route(`#/runs?agent=calc&from=${from}&model=openai%2Fgpt-5`)).toEqual({ section: "runs", runsOf: "calc" });
    expect(runsHash({ status: "failed", source: "codex", from, to, model: "openai/gpt-5" })).toBe(`#/runs?status=failed&source=codex&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&model=openai%2Fgpt-5`);
    expect(runsHash({ runsOf: "calc", from, model: "openai/gpt-5" })).toBe("#/runs?agent=calc");
    expect(route(runsHash({ from, model: "openai/gpt-5", archived: true }))).toEqual({ section: "runs", archived: true, from, model: "openai/gpt-5" });
    expect(queryPlaygroundHref(undefined, { from, model: "openai/gpt-5" })).toBe(`#/playground?operation=list-runs&from=${encodeURIComponent(from)}&model=openai%2Fgpt-5`);
    expect(route(queryPlaygroundHref(undefined, { to, model: "openai/gpt-5" }))).toEqual({ section: "playground", operation: "list-runs", to, model: "openai/gpt-5" });
    expect(route(`#/playground?operation=list-runs&agent=calc&to=${to}`)).toEqual({ section: "playground", operation: "list-runs", playgroundAgent: "calc" });
  });
  it("opens an agent's page at its address, and its editor under /edit; a new agent and the archived list are unchanged", () => {
    expect(route("#/agents/x")).toEqual({ section: "agents", agent: "x" });
    expect(route("#/agents/x/workflow")).toEqual({ section: "agents", agent: "x", tab: "workflow" });
    expect(route("#/agents/x/learning")).toEqual({ section: "agents", agent: "x", tab: "learning" });
    expect(route("#/agents/x/edit")).toEqual({ section: "agents", agent: "x", edit: true });
    expect(route("#/agents/new")).toEqual({ section: "agents", agent: null });
    expect(route("#/agents/new?editor")).toEqual({ section: "agents", agent: null, edit: true });
    expect(route("#/agents?archived=true")).toEqual({ section: "agents", archived: true });
    expect(route("#/agents")).toEqual({ section: "agents", archived: false });
  });
  it("keeps reserved new and connect agent IDs on their agent pages", () => {
    expect(route(agentHash("new"))).toEqual({ section: "agents", agent: "new", tab: "runs" });
    expect(route(agentHash("new", "edit"))).toEqual({ section: "agents", agent: "new", edit: true });
    expect(route(agentHash("connect"))).toEqual({ section: "agents", agent: "connect", tab: "runs" });
    expect(route(agentHash("connect", "edit"))).toEqual({ section: "agents", agent: "connect", edit: true });
    expect(route(agentHash("a b"))).toEqual({ section: "agents", agent: "a b" });
  });
});

// A server without GET /v2/stats (or one that fails it) says so on the page, never a "Loading..." that never ends.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
// The Playground's pickers watch their field's size; jsdom has no ResizeObserver (not a stub: the tests' own globals
// are unstubbed after each).
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); location.hash = ""; });

describe("App, a race's page", () => {
  it("reads the race's own runs alone: no runs list and no observations, which nobody sees there", async () => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const at = new URL(url, "http://serve.test");
      asked.push(`${at.pathname}${at.search}`);
      if (at.pathname === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (at.pathname === "/v2/capabilities") return json(200, { models: { source: "providers", ready: true }, harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
      if (at.pathname === "/v2/runs" || at.pathname === "/v2/agents") return json(200, { runs: [], agents: [], next_cursor: null });
      if (at.pathname === "/v2/observations") return json(200, { sessions: [], days: 30 });
      return json(404, { error: { code: "not_found", message: at.pathname, retryable: false } });
    });
    location.hash = "#/races/bench";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const end = Date.now() + 4000;
    while (!host.textContent?.includes("No run carries the label") && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(host.textContent).toContain("No run carries the label");
    const runs = asked.filter((a) => a.startsWith("/v2/runs"));
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((a) => new URLSearchParams(a.split("?")[1] ?? "").get("label") === "race:bench"), runs.join(" ")).toBe(true);
    expect(asked.filter((a) => a.startsWith("/v2/observations"))).toEqual([]);
  });
});

describe("App, Mission Control when the stats can't be read", () => {
  it("shows the error, not Loading for ever", async () => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url, "http://serve.test").pathname;
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") return json(200, { models: { source: "providers", ready: true }, harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
      if (path === "/v2/stats") return json(404, { error: { code: "not_found", message: "no route GET /v2/stats", retryable: false } });
      if (path === "/v2/runs" || path === "/v2/agents") return json(200, { runs: [], agents: [], next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    location.hash = "";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const end = Date.now() + 4000;
    while (!host.textContent?.includes("could not be read") && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(host.textContent).toContain("Mission Control could not be read");
    expect(host.textContent).toContain("not_found");
  });
});

describe("App, the race form when the capabilities can't be read", () => {
  it("says so with Try again, not Loading for ever, and Try again reads them and shows the form", async () => {
    let fail = true;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url, "http://serve.test").pathname;
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") return fail
        ? json(503, { error: { code: "unavailable", message: "The server is starting.", retryable: true } })
        : json(200, { models: { source: "providers", ready: true }, harnesses: [{ id: "pi", available: true, default_model: "anthropic/claude-sonnet-5-5", models: ["anthropic/claude-sonnet-5-5"] }], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
      if (path === "/v2/runs" || path === "/v2/agents") return json(200, { runs: [], agents: [], next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    location.hash = "#/races/new";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    await until(() => !!host.textContent?.includes("could not be read"));
    expect(host.textContent).toContain("The server's harnesses could not be read");
    fail = false;
    await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Try again")!.click(); });
    await until(() => !!host.textContent?.includes("Start the race"));
  });

  it("gives the form the server's tool offers and places: a started lane carries the tools a new agent gets there", async () => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const made: { tools?: string[] }[] = [];
    const started: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://serve.test").pathname;
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") return json(200, {
        models: { source: "providers", ready: true }, features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } },
        harnesses: [{ id: "pi", available: true, default_model: "anthropic/claude-sonnet-5-5", models: ["anthropic/claude-sonnet-5-5"] }],
        tools: [{ name: "read", available: true, harnesses: ["pi"] }, { name: "bash", available: true, sandbox_only: true, harnesses: ["pi"] }],
        places: { modes: ["runner", "sandbox"], boxes: [{ id: "local", available: true }], default_place: { mode: "sandbox", box: "local" } },
      });
      // The computers list a race waits for: Mode 1's, whose no-computer choice has no shell.
      if (path === "/v2/computers") return json(200, { kinds: [{ kind: "none", offered: true, groups: [], tools: [], settings: [], record: { available: false }, providers: [], shell: "none" }] });
      if (path === "/v2/agents" && init?.method === "POST") {
        const { definition } = JSON.parse(String(init.body)) as { definition: { id: string; tools?: string[] } };
        made.push(definition);
        return json(201, { agent_id: definition.id, revision: "rev-1", kind: "agentic", definition });
      }
      const runOf = /^\/v2\/agents\/([^/]+)\/runs$/.exec(path);
      if (runOf && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        started.push(decodeURIComponent(runOf[1]));
        return json(202, { run_id: `run-${started.length}`, agent_id: started.at(-1), status: "queued", state: "working", labels: body.labels });
      }
      if (path === "/v2/runs" || path === "/v2/agents") return json(200, { runs: [], agents: [], next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    location.hash = "#/races/new";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    await until(() => !!host.querySelector("textarea"));
    const area = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Fix the failing test");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Start the race")!.click(); });
    await until(() => started.length === 2);
    // The offers give read; the box by default gives bash too (with no places read, a lane gets no shell).
    expect(made.map((d) => d.tools)).toEqual([["read", "bash"], ["read", "bash"]]);
  });
});

describe("App, Mission Control after a failed read", () => {
  it("Try again reads the stats and the latest runs again, and shows them", async () => {
    let statsCalls = 0;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url, "http://serve.test").pathname;
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") return json(200, { models: { source: "providers", ready: true }, harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
      if (path === "/v2/stats") return ++statsCalls === 1
        ? json(503, { error: { code: "store_busy", message: "the store is busy", retryable: true } })
        : json(200, { agents: 3, runs: { total: 9, active: 0, needs_input: 0, failed: 0, status_unknown: 0, needs_review: 0 }, per_agent: [], cost: { usd: null, basis: null, unknown_runs: 9 }, archived: { agents: 0, runs: 0 }, analytics: ANALYTICS });
      if (path === "/v2/runs" || path === "/v2/agents") return json(200, { runs: [], agents: [], next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    location.hash = "";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const wait = async (ok: () => boolean) => { const end = Date.now() + 4000; while (!ok() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); }); };
    await wait(() => !!host.textContent?.includes("could not be read"));
    await act(async () => { [...host.querySelectorAll("button")].find((b) => /try again/i.test(b.textContent ?? ""))!.click(); });
    await wait(() => !host.textContent?.includes("could not be read"));
    expect(statsCalls).toBe(2);
    expect(host.textContent).toContain("Mission Control");
    expect(host.textContent).not.toContain("could not be read");
  });
});

// Settings shows only on a server with the tool keys routes, so the console never offers a page its server lacks.
describe("App, Settings", () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const keys = { keys: [servedKey({ id: "monid", kind: "tool", label: "Monid", fields: [{ name: "MONID_API_KEY", set: false, source: null, changed_at: null }], unlocks: ["monid.run"], harnesses: ["pi"], check: null })], reenter: null };
  // capabilities.tools with a choice of provider (web_search, web_fetch), as a server with tool settings lists them.
  const choiceTools = [
    { name: "web_search", summary: "Search the web", nodes: true, calls: true, available: true, harnesses: ["pi"], providers: ["auto", "native", "exa-keyless", "parallel"], provider: "auto", default_provider: "auto", resolves: { pi: "exa-keyless", "claude-agent": "native", codex: "native" }, permission: "allow", default_permission: "allow", permissions: ["allow", "ask", "deny"] },
    { name: "web_fetch", summary: "Fetch a page", nodes: true, calls: true, available: true, harnesses: ["pi"], providers: ["kernel", "parallel"], provider: "kernel", default_provider: "kernel", resolves: { pi: "kernel", "claude-agent": "native", codex: "native" }, permission: "allow", default_permission: "allow", permissions: ["allow", "ask", "deny"] },
  ];
  // `session`: GET /v2/auth/session's answer (the owner's password session unless a test says otherwise).
  async function open(features: Record<string, unknown>, hash: string, tools: unknown[] = [], session: Record<string, unknown> = { password_set: true, signed_in: true, secrets_writable: true }) {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://serve.test").pathname;
      asked.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/v2/auth/session") return json(200, session);
      if (path.startsWith("/v2/settings/tool-keys/")) return new Response(null, { status: 204 });
      if (path === "/v2/capabilities") return json(200, { models: { source: "providers", ready: true }, harnesses: [], tools, features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false }, ...features } });
      if (path === "/v2/settings/tools") return json(200, { web_search: { provider: "auto" }, web_fetch: { provider: "kernel" } });
      if (path === "/v2/settings/tool-keys") return json(200, keys);
      if (path === "/v2/settings/harness-keys") return json(200, { harnesses: [{ id: "model-agent", label: "Model Agent", named: true, ready: false, keys: [{ name: "harness:model-agent:MODEL_AGENT_API_KEY", set: false, source: null, changed_at: null }], kept: [], reenter: [] }] });
      if (path === "/v2/settings/api-keys") return json(200, { keys: [{ id: "01a20b30-b53a-7000-9abd-64340ac132cb", name: "billing app", created_at: "2026-11-03T12:00:00.000Z", last_used_at: null, secret: { name: "api-key:01a20b30-b53a-7000-9abd-64340ac132cb", set: true, source: "console", changed_at: "2026-11-03T12:00:00.000Z" } }], limit: 50 });
      if (path === "/v2/settings/webhook") return json(200, { configured: false });
      if (path === "/v2/settings/webhook/deliveries") return json(200, { attempts: [] });
      if (path === "/v2/settings/mcp-servers") return json(200, { servers: [] });
      if (path === "/v2/runs" || path === "/v2/agents") return json(200, { runs: [], agents: [], next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    location.hash = hash;
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const end = Date.now() + 4000;
    while (!host.querySelector('nav[aria-label="Navigation"] button') && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    const nav = () => [...host.querySelectorAll('nav[aria-label="Navigation"] button')].map((b) => b.textContent?.trim());
    return { host, nav, asked };
  }

  it("two saves in a row: only the newest capabilities read lands, so an older resolution never comes back", async () => {
    const tool = (provider: string, resolved: string) => [{ ...choiceTools[0], provider, resolves: { pi: resolved, "claude-agent": resolved, codex: resolved } }];
    let caps = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://serve.test").pathname;
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") {
        const n = ++caps;
        const body = (tools: unknown[]) => json(200, { harnesses: [], models: { source: "providers", ready: true }, tools, features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
        // The read after the first save answers last, with what was true before the second save.
        if (n === 2) { await new Promise((r) => setTimeout(r, 300)); return body(tool("native", "native")); }
        return body(n === 1 ? tool("auto", "exa-keyless") : tool("parallel", "parallel"));
      }
      if (path === "/v2/settings/tools") return json(200, init?.method === "PUT" ? JSON.parse(String(init.body)) : { web_search: { provider: "auto" } });
      if (path === "/v2/runs" || path === "/v2/agents") return json(200, { runs: [], agents: [], next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    location.hash = "#/settings/tools";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const wait = async (ok: () => boolean) => { const end = Date.now() + 3000; while (!ok() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
    const select = () => host.querySelector<HTMLButtonElement>('tr[data-tool="web_search"] button[aria-haspopup=listbox][aria-label="web_search provider"]');
    await wait(() => !!select());
    const choose = async (p: string) => { await pick(select()!, p); };
    await choose("native");
    await choose("parallel");
    await wait(() => caps >= 3 && !!host.querySelector('tr[data-tool="web_search"]')?.textContent?.includes("Parallel"));
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    const row = host.querySelector('tr[data-tool="web_search"]')!.textContent!;
    expect(row).toContain("pi: Parallel");
    expect(row).not.toContain("pi: native");
  });

  it("has Settings in the nav on a server with no features.tool_keys too: every server has MCP servers", async () => {
    const page = await open({}, "#/runs");
    expect(page.nav()).toContain("Runs");
    expect(page.nav()).toContain("Settings");
    await act(async () => { [...page.host.querySelectorAll<HTMLButtonElement>('nav[aria-label="Navigation"] button')].find((b) => b.textContent?.trim() === "Settings")!.click(); });
    expect(location.hash).toBe("#/settings/mcp");
  });

  it("#/settings/tools opens Tools, with a tab for each settings page, when the server offers a choice of provider", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" } }, "#/settings/tools", choiceTools);
    expect(page.host.querySelector("h1")?.textContent).toBe("Tools");
    expect([...page.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => [a.textContent, a.getAttribute("aria-current")])).toEqual([["API Keys", null], ["Tools", "page"], ["MCP servers", null], ["GitHub", null], ["Email", null], ["Computers", null], ["Workspace", null], ["Demo", null]]);
    expect(page.host.querySelector('tr[data-tool="web_search"] button[aria-haspopup=listbox]')).toBeTruthy();
    expect(page.asked).toContain("GET /v2/settings/tools");
  });

  it("#/settings/api-keys opens AgentRun API keys, a tab only on a server that makes them", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" }, api_keys: { routes: true, limit: 50, at_rest: "hashed" } }, "#/settings/api-keys");
    expect(page.host.querySelector("h1")?.textContent).toBe("AgentRun API keys");
    expect([...page.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => [a.textContent, a.getAttribute("aria-current")]).slice(0, 2)).toEqual([["API Keys", null], ["AgentRun API keys", "page"]]);
    expect(page.asked).toContain("GET /v2/settings/api-keys");
    expect(page.host.querySelector('[aria-label="Keys"]')?.textContent).toContain("billing app");
    // The owner's session (the session read's secrets_writable) makes one here.
    expect([...page.host.querySelectorAll("button")].some((b) => b.textContent === "Create key")).toBe(true);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const none = await open({ tool_keys: { routes: true, at_rest: "sealed" } }, "#/settings/keys");
    expect([...none.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => a.textContent)).not.toContain("AgentRun API keys");
  });

  it("#/settings/harness-keys opens Harness keys, a tab wherever the server serves its routes, as tool keys' is", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" }, harness_keys: { routes: true, at_rest: "sealed", harnesses: ["model-agent"] } }, "#/settings/harness-keys");
    expect(page.host.querySelector("h1")?.textContent).toBe("Harness keys");
    expect([...page.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => [a.textContent, a.getAttribute("aria-current")]).slice(0, 2)).toEqual([["API Keys", null], ["Harness keys", "page"]]);
    expect(page.asked).toContain("GET /v2/settings/harness-keys");
    expect(page.host.querySelector('[data-harness="model-agent"]')?.textContent).toContain("MODEL_AGENT_API_KEY");
    act(() => root?.unmount());
    document.body.innerHTML = "";
    // No recipe named: the tab is still offered (the page's own GET lists any id with keys kept, to remove them).
    const none = await open({ tool_keys: { routes: true, at_rest: "sealed" }, harness_keys: { routes: true, at_rest: "sealed", harnesses: [] } }, "#/settings/keys");
    expect([...none.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => a.textContent)).toContain("Harness keys");
    act(() => root?.unmount());
    document.body.innerHTML = "";
    // A server that serves no routes of them (an older one): no tab.
    const old = await open({ tool_keys: { routes: true, at_rest: "sealed" } }, "#/settings/keys");
    expect([...old.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => a.textContent)).not.toContain("Harness keys");
  });

  it("a server with a choice of provider and no tool keys has Settings, which opens on Tools", async () => {
    const page = await open({}, "#/runs", choiceTools);
    expect(page.nav()).toContain("Settings");
    await act(async () => { [...page.host.querySelectorAll<HTMLButtonElement>('nav[aria-label="Navigation"] button')].find((b) => b.textContent?.trim() === "Settings")!.click(); });
    for (let i = 0; i < 20; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(location.hash).toBe("#/settings/tools");
    expect(page.host.querySelector("h1")?.textContent).toBe("Tools");
    expect([...page.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => a.textContent?.trim())).toEqual(["Tools", "MCP servers", "GitHub", "Email", "Computers", "Workspace", "Demo"]);
  });

  // Secrets (Miguel, 11-09): an accounts-off loopback server's console session counts as the owner's, so the server says
  // secrets_writable there too; the console reads it on every server, and words a "no" by the server's reason.
  it("accounts off, the server saying the session may write secrets: Paste shows, with no sign-in or setup", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" } }, "#/settings/keys", [], { accounts: false, secrets_writable: true });
    expect(page.host.querySelector("h1")?.textContent).toBe("API Keys");
    expect([...page.host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Paste")).toBe(true);
  });

  it("accounts off at a non-loopback address: no Paste, and the no-accounts words", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" } }, "#/settings/keys", [], { accounts: false, secrets_writable: false, secrets_reason: "no_accounts" });
    expect(page.host.textContent).toContain("This server has no accounts: set secrets in its environment, or turn accounts on to change them here.");
    expect(page.host.textContent).not.toContain("Sign in with your password to change secrets.");
    expect([...page.host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Paste")).toBe(false);
  });

  it("accounts on, not the password session: no Paste, and the sign-in words", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" } }, "#/settings/keys", [], { password_set: true, signed_in: true, secrets_writable: false, secrets_reason: "sign_in" });
    expect(page.host.textContent).toContain("Sign in with your password to change secrets.");
    expect([...page.host.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Paste")).toBe(false);
  });

  it("shows Settings when the server has the routes, and #/settings/keys opens API Keys", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" } }, "#/settings/keys");
    expect(page.nav()).toContain("Settings");
    expect(page.host.querySelector('[aria-current="page"]')?.textContent?.trim()).toBe("Settings");
    expect(page.host.querySelector("h1")?.textContent).toBe("API Keys");
    expect(page.host.textContent).toContain("MONID_API_KEYMissing");
  });

  it("opens Settings → Webhook at #/settings/webhook on a server with the webhook routes, with a tab to each settings page", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" }, webhooks: { routes: true, events: ["run.needs_input", "run.ended"], signing: "standard-webhooks/v1", at_rest: "sealed" } }, "#/settings/webhook");
    expect(page.host.querySelector("h1")?.textContent).toBe("Webhook");
    expect(page.asked).toContain("GET /v2/settings/webhook");
    const tabs = [...page.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => [a.textContent?.trim(), a.getAttribute("href"), a.getAttribute("aria-current")]);
    expect(tabs).toEqual([["API Keys", "#/settings/keys", null], ["MCP servers", "#/settings/mcp", null], ["GitHub", "#/settings/github", null], ["Email", "#/settings/email", null], ["Computers", "#/settings/computers", null], ["Workspace", "#/settings/workspace", null], ["Webhook", "#/settings/webhook", "page"], ["Demo", "#/settings/demo", null]]);
  });

  it("has a tab for each settings page on a server with tool keys, a choice of provider and the webhook routes", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" }, webhooks: { routes: true, events: ["run.needs_input", "run.ended"], signing: "standard-webhooks/v1", at_rest: "sealed" } }, "#/settings/webhook", choiceTools);
    expect(page.host.querySelector("h1")?.textContent).toBe("Webhook");
    const tabs = [...page.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => [a.textContent?.trim(), a.getAttribute("href"), a.getAttribute("aria-current")]);
    expect(tabs).toEqual([["API Keys", "#/settings/keys", null], ["Tools", "#/settings/tools", null], ["MCP servers", "#/settings/mcp", null], ["GitHub", "#/settings/github", null], ["Email", "#/settings/email", null], ["Computers", "#/settings/computers", null], ["Workspace", "#/settings/workspace", null], ["Webhook", "#/settings/webhook", "page"], ["Demo", "#/settings/demo", null]]);
  });

  it("has no Webhook tab on a server without the webhook routes", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" } }, "#/settings/keys");
    const tabs = [...page.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => a.textContent?.trim());
    expect(tabs).toEqual(["API Keys", "MCP servers", "GitHub", "Email", "Computers", "Workspace", "Demo"]);
  });

  it("lists MCP servers in Settings on every server, its capabilities naming no MCP routes, and opens the page there", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" }, mcp_client: { transports: ["streamable-http"], auth: ["none", "bearer"], at_rest: "sealed", harnesses: ["pi"] } }, "#/settings/mcp");
    const tabs = [...page.host.querySelectorAll('nav[aria-label="Settings"] a')].map((a) => [a.textContent?.trim(), a.getAttribute("href"), a.getAttribute("aria-current")]);
    expect(tabs).toEqual([["API Keys", "#/settings/keys", null], ["MCP servers", "#/settings/mcp", "page"], ["GitHub", "#/settings/github", null], ["Email", "#/settings/email", null], ["Computers", "#/settings/computers", null], ["Workspace", "#/settings/workspace", null], ["Demo", "#/settings/demo", null]]);
    expect(page.asked).toContain("GET /v2/settings/mcp-servers");
  });

  it("reads the capabilities again after a key is saved, so the tools it unlocks are offered without a reload", async () => {
    const page = await open({ tool_keys: { routes: true, at_rest: "sealed" } }, "#/settings/keys");
    const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    const button = (label: RegExp) => [...page.host.querySelectorAll("button")].find((b) => label.test((b.textContent ?? "").trim()))!;
    const caps = () => page.asked.filter((a) => a === "GET /v2/capabilities").length;
    expect(caps()).toBe(1);
    await act(async () => { button(/^Paste$/).click(); }); await settle();
    const input = page.host.querySelector('input[name="MONID_API_KEY"]') as HTMLInputElement;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "not-a-real-key-0123"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { button(/^Save$/).click(); }); await settle();
    expect(page.asked).toContain("PUT /v2/settings/tool-keys/monid");
    expect(caps()).toBe(2);
  });
});

// Imported history and analytics remain available before a managed model is configured.
describe("App, Mission Control with imported history and no model key", () => {
  it("shows imported runs and analytics without asking for provider keys", async () => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const run = { run_id: "history-1", agent_id: "project", agent_version: 1, revision: "rev-1", kind: "agentic", status: "completed", state: "idle", title: "Existing coding session", created_at: "2026-10-30T06:00:00Z", ended_at: "2026-10-30T06:00:03Z", result: null, error: null, cost: null, imported_from: { source: "codex", session_id: "local-1" } };
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const u = new URL(url, "http://serve.test");
      asked.push(u.pathname);
      if (u.pathname === "/v2/auth/session") return json({ password_set: true, signed_in: true });
      if (u.pathname === "/v2/capabilities") return json({ harnesses: [{ id: "pi", available: true, default_model: null }], features: { tool_keys: { routes: true, at_rest: "sealed" } }, models: { source: "providers", default: null, ready: false, needs: "key" } });
      if (u.pathname === "/v2/stats") return json({ agents: 1, runs: { total: 1, active: 0, needs_input: 0, failed: 0, status_unknown: 0, needs_review: 0 }, per_agent: [{ agent_id: "project", name: "Existing project", runs: 1 }], cost: { usd: null, basis: null, unknown_runs: 1 }, archived: { agents: 0, runs: 0 }, analytics: { ...ANALYTICS, by_source: [{ source: "codex", ...ANALYTICS.totals, runs: 1 }] } });
      if (u.pathname === "/v2/runs") return json({ runs: u.searchParams.has("status") ? [] : [run], next_cursor: null });
      if (u.pathname === "/v2/agents") return json({ agents: [], next_cursor: null });
      return new Response("{}", { status: 404 });
    });
    location.hash = "";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const end = Date.now() + 4000;
    while (!host.querySelector('[aria-label="Start here"]') && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(host.textContent).toContain("Existing coding session");
    expect(host.querySelector('[aria-label="Analytics"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Model key"]')).toBeNull();
    expect(host.querySelector('[aria-label="No model"]')).toBeNull();
    expect(asked).not.toContain("/v2/settings/tool-keys");
    expect(host.querySelector('[aria-label="Start here"]')?.textContent).toContain("No model key needed");
  });
});

// Archive on a run's page hides it from the runs list and keeps it among the archived runs; the list's filters ask the
// server with its own parameters, and the address keeps them.
describe("App, archiving a run and filtering the runs list", () => {
  it("Archive moves the run out of the default list into the archived one; the state filter asks the server", async () => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const run = { run_id: "r1", place: { mode: "runner" }, agent_id: "calc", agent_version: 1, revision: "rv1", kind: "agentic", status: "completed", state: "idle", title: "What is two and two?", created_at: "2026-10-30T06:00:00Z", ended_at: "2026-10-30T06:00:03Z", result: { final_answer: "4" }, error: null, cost: null, archived_at: null as string | null };
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://serve.test");
      const method = init?.method ?? "GET";
      asked.push(`${method} ${u.pathname}${u.search}`);
      if (u.pathname === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (u.pathname === "/v2/capabilities") return json(200, { models: { source: "providers", ready: true }, harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
      if (u.pathname === "/v2/agents") return json(200, { agents: [], next_cursor: null });
      if (u.pathname === "/v2/runs") {
        const archived = u.searchParams.get("archived") === "true", status = u.searchParams.get("status");
        return json(200, { runs: [run].filter((r) => !!r.archived_at === archived && (!status || r.status === status)), next_cursor: null });
      }
      if (u.pathname === "/v2/runs/r1") return json(200, run);
      if (u.pathname === "/v2/runs/r1/archive" && method === "POST") { run.archived_at = "2026-11-01T07:00:00Z"; return json(200, run); }
      if (u.pathname === "/v2/runs/r1/files") return json(200, { run_id: "r1", files: [], complete: true, truncated: false });
      if (u.pathname === "/v2/runs/r1/timeline") return json(200, { run_id: "r1", place: { mode: "runner" }, status: "completed", state: "idle", rows: [], drop: [], reset: true, unchanged: false, final: true, has_more: false, next_after: 1 });
      return json(404, { error: { code: "not_found", message: u.pathname, retryable: false } });
    });
    location.hash = "#/runs";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const wait = async (ok: () => boolean, what: string) => {
      const end = Date.now() + 4000;
      while (!ok() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
      expect(ok(), what).toBe(true);
    };
    const button = (label: RegExp) => [...host.querySelectorAll("button")].find((b) => label.test((b.textContent ?? "").trim()));
    await wait(() => !!host.textContent?.includes("What is two and two?"), "the run is listed");
    await act(async () => { button(/What is two and two\?/)!.click(); });
    await wait(() => !!button(/^Archive$/), "the run's page offers Archive");
    await act(async () => { button(/^Archive$/)!.click(); });
    await wait(() => !!button(/^Unarchive$/), "the run reads archived");
    expect(asked).toContain("POST /v2/runs/r1/archive");
    expect([...host.querySelectorAll("header")].find((h) => h.textContent?.includes("What is two and two?"))?.textContent).toContain("Archived");
    location.hash = "#/runs";
    await wait(() => !!host.textContent?.includes("No runs yet"), "the default list leaves it out");
    expect(host.textContent).not.toContain("What is two and two?");
    await act(async () => { button(/^Archived$/)!.click(); });
    await wait(() => !!host.textContent?.includes("What is two and two?"), "the archived runs hold it");
    expect(location.hash).toBe("#/runs?archived=true");
    expect(host.querySelector("h1")?.textContent).toBe("Archived runs");
    const select = host.querySelector("button[aria-haspopup=listbox][aria-label='Runs in one state']") as HTMLButtonElement;
    await pick(select, "failed");
    await wait(() => !!host.textContent?.includes("No run matches."), "no archived run failed");
    expect(location.hash).toBe("#/runs?status=failed&archived=true");
    expect(asked).toContain("GET /v2/runs?limit=50&status=failed&archived=true");
  });
});

describe("App, an agent's address", () => {
  it("opens the agent's page, and /edit opens its settings", async () => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const calc = { agent_id: "calc", kind: "agentic", revision: "r1", revisions: 1, archived_at: null, definition: { version: 1, name: "Calc", instructions: "Answer.", harness: "pi", skills: [], tools: [] } };
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url, "http://serve.test").pathname;
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") return json(200, { models: { source: "providers", ready: true }, harnesses: [{ id: "pi", available: true }], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
      if (path === "/v2/agents") return json(200, { agents: [calc], next_cursor: null });
      if (path === "/v2/agents/calc") return json(200, calc);
      if (path === "/v2/agents/calc/runs" || path === "/v2/agents/calc/revisions") return json(200, { runs: [], revisions: [], next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    location.hash = "#/agents/calc";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const wait = async (ok: () => boolean) => { const end = Date.now() + 4000; while (!ok() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); }); };
    await wait(() => !!host.textContent?.includes("No runs of this agent yet."));
    expect(host.querySelector('[role="tab"]')?.textContent).toBe("Runs");
    expect(host.textContent).not.toContain("Save revision");
    await act(async () => { location.hash = "#/agents/calc/edit"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    // The editor's Save, off until an edit: "Saved", with the revision once revisions are read.
    const saveButton = () => [...host.querySelectorAll("button")].find((b) => /^(Save revision|Saved)/.test(b.textContent?.trim() ?? ""));
    await wait(() => !!saveButton());
    expect(saveButton()).toBeTruthy();
    expect(host.querySelector('header[aria-label="Agent toolbar"] button[aria-label="Agent settings"]')).toBeNull();
    expect(host.querySelector('[role="tab"]')).toBeNull();
    expect(host.querySelector('nav[aria-label="Agent settings sections"] [aria-current="page"]')?.textContent?.trim()).toMatch(/^General/);
  });

  it("opens the editor creating, blank, after an agent named new's editor: it never keeps that agent", async () => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const named = { agent_id: "new", kind: "agentic", revision: "r1", revisions: 1, archived_at: null, definition: { version: 1, name: "Calc", instructions: "Answer.", harness: "pi", skills: [], tools: [] } };
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url, "http://serve.test").pathname;
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") return json(200, { models: { source: "providers", ready: true }, harnesses: [{ id: "pi", available: true }] });
      if (path === "/v2/agents") return json(200, { agents: [named], next_cursor: null });
      if (path === "/v2/agents/new") return json(200, named);
      if (path === "/v2/agents/new/runs" || path === "/v2/agents/new/revisions") return json(200, { runs: [], revisions: [], next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    location.hash = "#/agents/new/edit";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const wait = async (ok: () => boolean) => { const end = Date.now() + 4000; while (!ok() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); }); };
    const name = () => host.querySelector<HTMLInputElement>("#agent-name");
    await wait(() => name()?.value === "Calc");
    expect(name()?.readOnly).toBe(true);
    await act(async () => { location.hash = "#/agents/new?editor"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    await wait(() => name()?.value === "");
    expect(name()?.value).toBe("");
    expect(name()?.readOnly).toBe(false);
    expect([...host.querySelectorAll("h1")].map((h) => h.textContent)).toContain("New agent");
  });
});

// An agent made in this console is named at once wherever its runs show, never by its id until a reload.
describe("App, the agents' names", () => {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const made = recorded<Agent>("write.agent-create").body;
  const started: Run = { ...recorded<Run>("start.run").body, agent_id: made.agent_id };
  /** A server over the recorded agents (`active`, a copy, so a create never changes the recording; `archived`) and `runs`:
   *  a create adds the recorded create's agent, and a start of it answers `started` and lists it. `archivedFails`: its read
   *  of the archived agents answers 503. */
  function server({ active = [...agentsList()], archived = [] as Agent[], runs = [] as Run[], archivedFails = false } = {}) {
    const page = (r: Run): TimelinePage => ({ cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, run_id: r.run_id, status: r.status, state: r.state, rows: [], drop: [], reset: true, unchanged: false, final: true, has_more: false, next_after: 1 });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://serve.test");
      const method = init?.method ?? "GET";
      const [, , what, id, sub] = u.pathname.split("/").map(decodeURIComponent);
      if (what === "auth") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (what === "capabilities") return json(200, recorded("capabilities").body);
      if (what === "stats") return json(200, {});
      if (what === "agents" && !id && method === "POST") { active.push(made); return json(201, made); }
      if (what === "agents" && !id && u.searchParams.get("archived") && archivedFails) return json(503, { error: { code: "store_busy", message: "the store is busy", retryable: true } });
      if (what === "agents" && !id) return json(200, { agents: u.searchParams.get("archived") ? archived : active, next_cursor: null });
      if (what === "agents" && !sub) return json(200, [...active, ...archived].find((a) => a.agent_id === id), { etag: `"${made.revision}"` });
      if (what === "agents" && sub === "runs" && method === "POST") { runs.unshift(started); return json(202, started); }
      if (what === "agents" && sub === "runs") return json(200, { runs: runs.filter((r) => r.agent_id === id), next_cursor: null });
      if (what === "runs" && !id) return json(200, { runs, next_cursor: null });
      const run = runs.find((r) => r.run_id === id);
      if (what === "runs" && run && !sub) return json(200, run);
      if (what === "runs" && run && sub === "timeline") return json(200, page(run));
      if (what === "runs" && run && sub === "files") return json(200, { run_id: run.run_id, files: [], complete: true, truncated: false });
      return json(404, { error: { code: "not_found", message: u.pathname, retryable: false } });
    });
  }
  async function open(hash: string) {
    location.hash = hash;
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const until = async (ok: () => boolean) => { for (let i = 0; i < 160 && !ok(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); }); expect(ok()).toBe(true); };
    const button = (label: RegExp) => [...host.querySelectorAll("button")].find((b) => label.test((b.textContent ?? "").trim()));
    const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    const rows = () => [...host.querySelectorAll("tbody tr")].map((r) => r.textContent ?? "");
    return { host, until, button, type, rows };
  }

  it("names an agent made here, not by its id, on its run's page and in Runs, with no reload", async () => {
    server();
    const { host, until, button, type, rows } = await open("#/playground?operation=create-agent");
    // The blank request is the manual creation path linked from the coding-agent handoff.
    await until(() => !!host.querySelector('[aria-label="Name"]'));
    await type(host.querySelector<HTMLInputElement>('[aria-label="Name"]')!, made.definition.name!);
    await type(host.querySelector<HTMLTextAreaElement>('[aria-label="Instructions"]')!, made.definition.instructions!);
    await act(async () => { button(/^Send request$/)!.click(); });
    const link = () => [...host.querySelectorAll("a")].find((a) => a.textContent === "Open agent");
    await until(() => !!link());
    await act(async () => { link()!.click(); });
    await until(() => location.hash === `#/agents/${encodeURIComponent(made.agent_id)}`);
        await act(async () => { location.hash = `#/playground?agent=${encodeURIComponent(made.agent_id)}`; });
    await until(() => wordsOf(host.querySelector('button[aria-haspopup="listbox"][aria-label="Agent"]')) === made.definition.name);
    await type(host.querySelector<HTMLTextAreaElement>("textarea")!, "Check the 2.3.0 entry.");
    await act(async () => { button(/send request/i)!.click(); });
    await until(() => !!button(/Open this run/));
    await act(async () => { button(/Open this run/)!.click(); });
    await until(() => location.hash === `#/runs/${encodeURIComponent(started.run_id)}` && !button(/Open this run/) && !!host.querySelector('nav[aria-label="Breadcrumb"]'));
    // The run's page names its agent in its breadcrumb.
    await until(() => host.textContent!.includes(made.definition.name!));
    expect(host.textContent).not.toContain(made.agent_id);
    // Runs names it too.
    await act(async () => { location.hash = "#/runs"; });
    await until(() => rows().some((r) => r.includes(made.definition.name!)));
    expect(rows().join("\n")).not.toContain(made.agent_id);
  });

  it("opens the requested agent in the Playground and names its first run correctly", async () => {
    server();
    const { host, until, button, type } = await open("#/playground?operation=create-agent");
    // The blank request is the manual creation path linked from the coding-agent handoff.
    await until(() => !!host.querySelector('[aria-label="Name"]'));
    await type(host.querySelector<HTMLInputElement>('[aria-label="Name"]')!, made.definition.name!);
    await type(host.querySelector<HTMLTextAreaElement>('[aria-label="Instructions"]')!, made.definition.instructions!);
    await act(async () => { button(/^Send request$/)!.click(); });
    const link = () => [...host.querySelectorAll("a")].find((a) => a.textContent === "Open agent");
    await until(() => !!link());
    await act(async () => { link()!.click(); });
    await until(() => location.hash === `#/agents/${encodeURIComponent(made.agent_id)}`);
    // Straight to the Playground, as a person tries a new agent: it is offered there, picked, and run.
    await act(async () => { location.hash = `#/playground?agent=${encodeURIComponent(made.agent_id)}`; });
    const pick = () => host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"][aria-label="Agent"]');
    await until(() => wordsOf(pick()) === made.definition.name);
    await type(host.querySelector<HTMLTextAreaElement>("textarea")!, "Check the 2.3.0 entry.");
    await act(async () => { button(/send request/i)!.click(); });
    // The run panel's breadcrumb names the agent, as the run's page does.
    const crumb = () => host.querySelector('nav[aria-label="Breadcrumb"]')?.textContent ?? "";
    await until(() => crumb().includes(`Run ${runLabel(started.run_id)}`));
    await until(() => crumb().includes(made.definition.name!));
    expect(crumb()).not.toContain(made.agent_id);
  });

  it("puts Start a run's agent beside the operation on one row, and names the path once", async () => {
    const [first] = agentsList();
    server({ active: [first] });
    const { host, until } = await open("#/playground");
    const agent = () => host.querySelector('button[aria-haspopup="listbox"][aria-label="Agent"]');
    await until(() => !!agent());
    const row = host.querySelector<HTMLElement>('[aria-label="Playground agent"]')!;
    expect(host.querySelectorAll("#api-operation"), "one operation picker").toHaveLength(1);
    expect(row.contains(host.querySelector("#api-operation")), "on the agent's row").toBe(true);
    expect(row.contains(agent())).toBe(true);
    expect(row.textContent!.match(/\/v2\/agents\//g), "the path once, with the agent's id").toHaveLength(1);
    expect(row.textContent).toContain(`/v2/agents/${first.agent_id}/runs`);
    await act(async () => { location.hash = "#/playground?operation=list-runs"; });
    await until(() => !host.querySelector('[aria-label="Playground agent"]'));
    expect(host.querySelectorAll("#api-operation"), "another operation keeps the page's row").toHaveLength(1);
  });

  it("updates the Playground target when its URL changes and never substitutes a missing agent", async () => {
    const [first, second] = agentsList();
    server({ active: [first, second] });
    const { host, until } = await open(`#/playground?agent=${encodeURIComponent(second.agent_id)}`);
    const selected = () => wordsOf(host.querySelector('button[aria-haspopup="listbox"][aria-label="Agent"]'));
    await until(() => selected() === second.definition.name);
    expect(selected()).toBe(second.definition.name);
    await act(async () => { location.hash = `#/playground?agent=${encodeURIComponent(first.agent_id)}`; });
    await until(() => selected() === first.definition.name);
    expect(selected()).toBe(first.definition.name);
    await act(async () => { location.hash = "#/playground?agent=missing-agent"; });
    await until(() => !!host.querySelector('[role="alert"]'));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("selected agent is unavailable or archived");
    expect(host.querySelector('button[aria-haspopup="listbox"][aria-label="Agent"]')).toBeNull();
    expect([...host.querySelectorAll("button")].some((b) => /send request/i.test(b.textContent ?? ""))).toBe(false);
  });
  it("edits the agent selected in the run form when it differs from the original link", async () => {
    const [first, second] = agentsList();
    server({ active: [first, second] });
    const { host, until } = await open(`#/playground?agent=${encodeURIComponent(first.agent_id)}`);
    const picker = () => host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"][aria-label="Agent"]');
    await until(() => !!picker());
    await act(async () => { picker()!.click(); });
    await until(() => !!document.querySelector('[role="listbox"]'));
    await act(async () => {
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === second.definition.name)!;
      option.click();
    });
    await until(() => wordsOf(picker()) === second.definition.name);
    await pick(host.querySelector<HTMLButtonElement>("#api-operation")!, "edit-agent");
    await until(() => location.hash.includes(`agent=${encodeURIComponent(second.agent_id)}`) && !!host.querySelector('input[aria-label="Name"]'));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!.value).toBe(second.definition.name);
  });

  it("names a run of an archived agent, which is not gone, and shows the id of one that is", async () => {
    const [kept, ...active] = agentsList();
    const gone = "01a18400-0000-7000-8000-000000000000";
    const run = recorded<Run>("start.run").body;
    server({ active, archived: [{ ...kept, archived_at: "2026-11-02T12:00:00Z" }], runs: [{ ...run, agent_id: kept.agent_id }, { ...run, run_id: `${run.run_id}-2`, agent_id: gone }] });
    const { until, rows } = await open("#/runs");
    await until(() => rows().length === 2 && rows()[0].includes(kept.definition.name!));
    expect(rows()[1]).toContain(gone);
  });

  it("keeps the active agents' names when the read of the archived ones fails, and shows no id as gone meanwhile", async () => {
    const [mine, ...rest] = agentsList();
    const [kept] = rest;
    const run = recorded<Run>("start.run").body;
    server({ active: [mine], archived: [{ ...kept, archived_at: "2026-11-02T12:00:00Z" }], archivedFails: true, runs: [{ ...run, agent_id: mine.agent_id }, { ...run, run_id: `${run.run_id}-2`, agent_id: kept.agent_id }] });
    const { until, rows } = await open("#/runs");
    await until(() => rows().length === 2 && rows()[0].includes(mine.definition.name!));
    // The archived agent's name could not be read: its run shows neither a name nor an id that would read as gone.
    expect(rows()[1]).not.toContain(kept.agent_id);
    expect(rows()[1]).not.toContain(kept.definition.name!);
  });
});

describe("App, the playground when its agents can't be read", () => {
  it("says the server's refusal in words, with its own message", async () => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url, "http://serve.test").pathname;
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") return json(200, { models: { source: "providers", ready: true }, harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
      if (path === "/v2/agents") return json(400, { error: { code: "invalid_cursor", message: "that cursor is not one this server gave", retryable: false } });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    location.hash = "#/playground";
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    const end = Date.now() + 4000;
    while (!host.textContent?.includes("could not be read") && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(host.querySelector('[role="alert"] p')?.textContent).toBe("The agents could not be read: The server turned the request down. Its words say why: change what they name, then try again. (that cursor is not one this server gave)");
  });
});

// Execution setup is shown in the Playground only. Browsing history and agents needs no provider key.
describe("App, the no-model bar", () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  // `keys`: whether the server keeps tool keys (features.tool_keys, always sealed), or has no key routes at all.
  const serve = (models: () => Record<string, unknown>, keys: boolean | "unavailable" = true, stats?: unknown, listed: Agent[] = []) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://serve.test").pathname;
      asked.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") return json(200, { harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false }, ...(keys ? { tool_keys: { routes: true, at_rest: keys === "unavailable" ? "unavailable" : "sealed" } } : {}) }, models: models() });
      if (path === "/v2/settings/tool-keys") return json(200, { keys: [], reenter: null });
      if (path === "/v2/stats") return stats ? json(200, stats) : json(404, { error: { code: "not_found", message: "no route GET /v2/stats", retryable: false } });
      if (path === "/v2/runs" || path === "/v2/agents") return json(200, { runs: [], agents: listed, next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    return asked;
  };
  const mount = async (hash: string) => {
    location.hash = hash;
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    return host;
  };
  const until = async (done: () => boolean) => { const end = Date.now() + 4000; while (!done() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); }); };
  const bar = (host: HTMLElement) => host.querySelector('[aria-label="No model"]');

  it("says what to set in the Playground, leading with the Settings link, and goes once the server says ready, read again when the page comes back into view", async () => {
    let ready = false;
    const asked = serve(() => ({ source: "providers", default: ready ? "anthropic/claude-sonnet-5-5" : null, ready, needs: ready ? null : "key" }));
    const host = await mount("#/playground");
    await until(() => !!bar(host));
    expect(bar(host)?.textContent).toBe("No model yet. Add a key in Settings → Model keys (one OpenRouter key gives every harness its model), and it takes effect at once. Or set OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, PARTICLE_API_KEY, GEMINI_API_KEY, XAI_API_KEY, DEEPSEEK_API_KEY or TRUSTEDROUTER_API_KEY where AgentRun starts, and restart.");
    expect(bar(host)?.querySelector("a")?.textContent).toBe("Add a key in Settings → Model keys");
    expect(bar(host)?.querySelector("a")?.getAttribute("href")).toBe("#/settings/keys");
    ready = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await until(() => !bar(host));
    expect(bar(host)).toBeNull();
    expect(asked.filter((a) => a === "GET /v2/capabilities").length).toBeGreaterThanOrEqual(2);
  });

  it("sits above the run request panels, leaving their footer in view, and is absent from the new-agent editor", async () => {
    serve(() => ({ source: "providers", default: null, ready: false, needs: "key" }), true, undefined, agentsList());
    const host = await mount("#/playground");
    const request = () => host.querySelector('section[aria-label="Request"]');
    await until(() => !!bar(host) && !!request());
    // Execution setup stays outside the request's scrolling panel, whose footer does not shrink out of view.
    expect(request()!.contains(bar(host))).toBe(false);
    expect(bar(host)!.compareDocumentPosition(request()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar(host)!.parentElement!.className.split(" ")).toEqual(expect.arrayContaining(["flex", "flex-col", "min-h-0"]));
    expect(request()!.querySelector("footer")!.className.split(" ")).toContain("shrink-0");
    // Configuring an agent or handing it to a local coding agent needs no model key on this server.
    await act(async () => { location.hash = "#/agents/new"; });
    await until(() => !!host.querySelector("#agent-name"));
    expect(bar(host)).toBeNull();
  });

  it("opens the shared editor directly and keeps the legacy creation link", async () => {
    serve(() => ({ source: "providers", default: null, ready: false, needs: "key" }), true, undefined, agentsList());
    const host = await mount("#/agents/new");
    await until(() => !!host.querySelector("#agent-name"));
    await act(async () => { location.hash = "#/agents/new?editor"; });
    const heading = () => [...host.querySelectorAll("h1")].map((h) => h.textContent);
    await until(() => heading().includes("New agent"));
    expect(host.textContent).not.toContain("What do you want to build?");
    expect(host.querySelector("#agent-name")).not.toBeNull();
  });

  it("reads the capabilities again on its own while no model is ready, and stops once one is", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let ready = false;
    const asked = serve(() => ({ source: "providers", default: null, ready, needs: ready ? null : "key" }));
    const host = await mount("#/playground");
    await until(() => !!bar(host));
    const reads = () => asked.filter((a) => a === "GET /v2/capabilities").length;
    const before = reads();
    ready = true;
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await until(() => !bar(host));
    expect(reads()).toBe(before + 1);
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(reads()).toBe(before + 1);
    vi.useRealTimers();
  });

  it("says to set a key and restart where the server keeps no keys, one OpenRouter key giving every harness its model", async () => {
    serve(() => ({ source: "providers", default: null, ready: false, needs: "key" }), false);
    const host = await mount("#/playground");
    await until(() => !!bar(host));
    expect(bar(host)?.textContent).toBe("No model yet. Set OPENROUTER_API_KEY (one key gives every harness its model), ANTHROPIC_API_KEY, OPENAI_API_KEY, PARTICLE_API_KEY, GEMINI_API_KEY, XAI_API_KEY, DEEPSEEK_API_KEY or TRUSTEDROUTER_API_KEY, and restart.");
    expect(bar(host)?.querySelector("a")).toBeNull();
  });

  it("says to set a key and restart, with no Settings link, where the server has key routes but no seal key to keep one", async () => {
    serve(() => ({ source: "providers", default: null, ready: false, needs: "key" }), "unavailable");
    const host = await mount("#/playground");
    await until(() => !!bar(host));
    expect(bar(host)?.textContent).toBe("No model yet. Set OPENROUTER_API_KEY (one key gives every harness its model), ANTHROPIC_API_KEY, OPENAI_API_KEY, PARTICLE_API_KEY, GEMINI_API_KEY, XAI_API_KEY, DEEPSEEK_API_KEY or TRUSTEDROUTER_API_KEY, and restart.");
    expect(bar(host)?.querySelector("a")).toBeNull();
  });

  // Settings → Model keys holds only some providers' keys, so for a named default the bar names no Settings path at all.
  for (const model of ["anthropic/claude-sonnet-5-5", "deepseek/deepseek-v4-pro"])
    it(`names the server's default model ${model} and says to set its provider's key and restart, with no Settings link or OpenRouter promise, where the server keeps keys`, async () => {
      serve(() => ({ source: "providers", default: model, ready: false, needs: "key" }));
      const host = await mount("#/playground");
      await until(() => !!bar(host));
      expect(bar(host)?.textContent).toBe(`No model yet. This server's default model is ${model}: set its provider's key where AgentRun starts, and restart.`);
      expect(bar(host)?.querySelector("a")).toBeNull();
    });

  it("names the server's default model and says to set its provider's key and restart where the server can't keep a key", async () => {
    serve(() => ({ source: "providers", default: "anthropic/claude-sonnet-5-5", ready: false, needs: "key" }), "unavailable");
    const host = await mount("#/playground");
    await until(() => !!bar(host));
    expect(bar(host)?.textContent).toBe("No model yet. This server's default model is anthropic/claude-sonnet-5-5: set its provider's key where AgentRun starts, and restart.");
    expect(bar(host)?.querySelector("a")).toBeNull();
  });

  it("says to name the gateway's model in AGENT_MODEL, or add a model key in Settings, with no OpenRouter promise, where the server sends its models to a gateway", async () => {
    serve(() => ({ source: "gateway", default: null, ready: false, needs: "key" }));
    const host = await mount("#/playground");
    await until(() => !!bar(host));
    expect(bar(host)?.textContent).toBe("No model yet. This server sends its models to a gateway: name the gateway's model in AGENT_MODEL where AgentRun starts, and restart, or add a model key in Settings → Model keys.");
    expect(bar(host)?.querySelector("a")?.textContent).toBe("add a model key in Settings → Model keys");
    expect(bar(host)?.querySelector("a")?.getAttribute("href")).toBe("#/settings/keys");
  });

  it("says only to name the gateway's model in AGENT_MODEL, with no Settings link, on a gateway server that can't keep a key", async () => {
    serve(() => ({ source: "gateway", default: null, ready: false, needs: "key" }), "unavailable");
    const host = await mount("#/playground");
    await until(() => !!bar(host));
    expect(bar(host)?.textContent).toBe("No model yet. This server sends its models to a gateway: name the gateway's model in AGENT_MODEL where AgentRun starts, and restart.");
    expect(bar(host)?.querySelector("a")).toBeNull();
  });

  it("names AGENT_MODEL for execution when it is the problem, with no key request on the first screen", async () => {
    serve(() => ({ source: "providers", default: "acme/unknown", ready: false, needs: "model" }), false);
    const host = await mount("#/playground");
    await until(() => !!bar(host));
    expect(bar(host)?.textContent).toBe("This server's default model doesn't run here: set AGENT_MODEL to a model it knows, and restart.");
    expect(bar(host)?.querySelector("a")).toBeNull();
    act(() => root!.unmount()); root = undefined;
    const first = await mount("");
    await until(() => !!first.textContent?.includes("Mission Control could not be read"));
    expect(first.querySelector('section[aria-label="Model key"]')).toBeNull();
    expect(bar(first)).toBeNull();
  });

  // Every capabilities read goes through one guarded reader: a read the page made earlier that answers after a newer
  // one (a slow poll, then the next) never puts the older answer back.
  it("never puts back an older capabilities answer that comes after a newer one", async () => {
    let ready = false;
    let hold: ((r: Response) => void) | undefined;
    let held = false;
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url, "http://serve.test").pathname;
      if (path === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
      if (path === "/v2/capabilities") {
        const body = { harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false }, tool_keys: { routes: true, at_rest: "sealed" } }, models: { source: "providers", default: ready ? "anthropic/claude-sonnet-5-5" : null, ready, needs: ready ? null : "key" } };
        if (held) { held = false; return new Promise<Response>((resolve) => { hold = resolve; }); }
        return json(200, body);
      }
      if (path === "/v2/runs" || path === "/v2/agents") return json(200, { runs: [], agents: [], next_cursor: null });
      return json(404, { error: { code: "not_found", message: path, retryable: false } });
    });
    const host = await mount("#/playground");
    await until(() => !!bar(host));
    held = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    ready = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await until(() => !bar(host));
    expect(bar(host)).toBeNull();
    await act(async () => { hold!(json(200, { harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } }, models: { source: "providers", default: null, ready: false, needs: "key" } })); });
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(bar(host)).toBeNull();
  });

  it("does not ask for model credentials while browsing agents, runs or Settings", async () => {
    for (const hash of ["#/agents", "#/runs", "#/settings/keys"]) {
      serve(() => ({ source: "providers", default: null, ready: false, needs: "key" }));
      const host = await mount(hash);
      await until(() => !!host.querySelector('[aria-label="Navigation"]'));
      expect(bar(host)).toBeNull();
      expect(host.querySelector('[aria-label="Model key"]')).toBeNull();
      act(() => root!.unmount()); root = undefined;
    }
  });

});

// A run page's back arrow goes back: to the console page the person came from (the runs list, the agent's page), or, on a
// run opened at its own address (a link from elsewhere), to its agent's page. The breadcrumb's agent name links there too.
describe("App, a run page's back arrow", () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const run = { run_id: "r1", place: { mode: "runner" }, agent_id: "calc", agent_version: 1, revision: "rv1", kind: "agentic", status: "completed", state: "idle", title: "What is two and two?", created_at: "2026-10-30T06:00:00Z", ended_at: "2026-10-30T06:00:03Z", result: { final_answer: "4" }, error: null, cost: null, archived_at: null };
  const calc = { agent_id: "calc", kind: "agentic", revision: "rv1", revisions: 1, archived_at: null, definition: { version: 1, name: "Calc", instructions: "Answer.", harness: "pi", skills: [], tools: [] } };
  const serve = () => vi.stubGlobal("fetch", async (url: string) => {
    const u = new URL(url, "http://serve.test");
    if (u.pathname === "/v2/auth/session") return json(200, { password_set: true, signed_in: true, secrets_writable: true });
    if (u.pathname === "/v2/capabilities") return json(200, { models: { source: "providers", ready: true }, harnesses: [], features: { messages: { steer: false, answer: true, follow_up: true, steer_workflow_runs: false } } });
    if (u.pathname === "/v2/agents") return json(200, { agents: [calc], next_cursor: null });
    if (u.pathname === "/v2/runs") return json(200, { runs: [run], next_cursor: null });
    if (u.pathname === "/v2/runs/r1") return json(200, run);
    if (u.pathname === "/v2/runs/r1/files") return json(200, { run_id: "r1", files: [], complete: true, truncated: false });
    if (u.pathname === "/v2/runs/r1/timeline") return json(200, { run_id: "r1", place: { mode: "runner" }, status: "completed", state: "idle", rows: [], drop: [], reset: true, unchanged: false, final: true, has_more: false, next_after: 1 });
    return json(404, { error: { code: "not_found", message: u.pathname, retryable: false } });
  });
  const wait = async (ok: () => boolean, what: string) => {
    const end = Date.now() + 4000;
    while (!ok() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(ok(), what).toBe(true);
  };
  const mount = () => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(App)));
    return host;
  };
  const back = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('nav[aria-label="Breadcrumb"] button[aria-label="Back"]');
  // Each test starts as a page load would: an address the console never numbered.
  // (The address's own hashchange is let through first, before the console is there to number it.)
  const fresh = async (hash: string) => { location.hash = hash; await new Promise((r) => setTimeout(r, 20)); history.replaceState(null, ""); };

  it("goes back to the runs list a run was opened from", async () => {
    serve(); await fresh("#/runs");
    const host = mount();
    await wait(() => !!host.textContent?.includes("What is two and two?"), "the run is listed");
    await act(async () => { [...host.querySelectorAll("button")].find((b) => /What is two and two\?/.test(b.textContent ?? ""))!.click(); });
    await wait(() => !!back(host), "the run's page has a back arrow");
    expect(location.hash).toBe("#/runs/r1");
    await act(async () => { back(host)!.click(); });
    await wait(() => location.hash === "#/runs", "back on the runs list");
  });

  it("goes back to the agent's page a run was opened from", async () => {
    serve(); await fresh("#/agents/calc");
    const host = mount();
    await act(async () => { location.hash = "#/runs/r1"; });
    await wait(() => !!back(host), "the run's page has a back arrow");
    await act(async () => { back(host)!.click(); });
    await wait(() => location.hash === "#/agents/calc", "back on the agent's page");
  });

  it("a run opened at its own address goes to its agent's page, whose name in the breadcrumb links there too", async () => {
    serve(); await fresh("#/runs/r1");
    const host = mount();
    await wait(() => !!back(host), "the run's page has a back arrow");
    const name = host.querySelector<HTMLAnchorElement>('nav[aria-label="Breadcrumb"] a');
    expect(name?.textContent).toBe("Calc");
    expect(name?.getAttribute("href")).toBe("#/agents/calc");
    await act(async () => { back(host)!.click(); });
    await wait(() => location.hash === "#/agents/calc", "on the agent's page");
  });
});
