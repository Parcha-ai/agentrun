import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HELD_POLL_MS } from "./SignIns";
import { AgentPage, agentHash } from "./AgentPage";
import { agentFixture, archivedAgents, editorCaps, recorded } from "@/fixtures";
import type { Places } from "@/lib/place";
import type { Agent } from "@/lib/agentForm";
import { ClientError } from "@/lib/client";
import { ANALYTICS, statsWith } from "./AgentAnalytics.sample";
import type { Run } from "@/lib/v2";
import type { Upload } from "@/lib/uploads";
import type { NativeBinding } from "@/lib/native";
import { optionsOf, pick, picker } from "@/test/picker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const runsOf = (slug: string) => recorded<{ runs: Run[] }>(`agent.${slug}.runs`).body.runs;
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(() => { act(() => roots.splice(0).forEach((root) => root.unmount())); document.body.innerHTML = ""; localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks(); });
const settle = async () => { await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); }); };
type Page = { runs: Run[]; next_cursor: string | null };
type Opts = {
  efforts?: string[];
  runs?: Run[]; next?: string | null; read?: (cursor: string | null) => Promise<Page>; agentRead?: () => Promise<Agent>; reads?: (n: number) => Promise<Agent>;
  tab?: string; stats?: () => Promise<unknown>; models?: { default: string; source: string; route_prefix?: string | null };
  harnesses?: { id: string; default_model?: string | null; available?: boolean; reason?: string; needs?: ("key" | "chatgpt")[] }[];
  places?: Places | null; learning?: "on" | "off" | null; strict?: boolean; agentError?: unknown; upload?: Upload;
};
async function open(agent: Agent, { runs = runsOf("invoice-checker"), next = null, read, agentRead, reads, tab, stats = async () => statsWith(ANALYTICS), models, harnesses, efforts, places, learning, strict, agentError, upload }: Opts = {}) {
  const went: string[] = [];
  const asked: string[] = [];
  const starts = vi.fn(); const timelines = vi.fn();
  const statsAsked: string[] = [];
  let agentReads = 0;
  const v2 = {
    statsOver: async ({ from, agent: of }: { from?: string; agent?: string }) => { statsAsked.push(`stats ${of} from ${from}`); return stats(); },
    getAgent: async (id: string) => { asked.push(`agent ${id}`); if (agentError) throw agentError; const n = agentReads++; return { agent: reads ? await reads(n) : agentRead ? await agentRead() : agent, etag: null }; },
    listAgentRuns: async (id: string, _limit: number, cursor: string | null, archived: boolean) => {
      asked.push(`runs ${id}${cursor ? ` after ${cursor}` : ""}${archived ? " archived" : ""}`);
      return read ? read(cursor) : { runs, next_cursor: next };
    },
    startRun: starts, getTimeline: timelines,
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host); roots.push(root);
  const props = { v2: v2 as never, agentId: agent.agent_id, routePrefix: models?.route_prefix, harnesses: harnesses ?? (models ? [{ id: "pi", default_model: models.default }] : editorCaps.harnesses), efforts, places, ...(upload ? { upload } : {}), go: (h: string) => went.push(h), tab, learning };
  act(() => root.render(strict ? createElement(StrictMode, null, createElement(AgentPage, props)) : createElement(AgentPage, props)));
  await settle();
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label)!;
  const click = async (label: string) => { await act(async () => button(label).click()); await settle(); };
  const tabs = () => [...host.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
  const fact = (name: string) => [...host.querySelectorAll("dt")].find((t) => (t.querySelector("span")?.textContent ?? t.textContent) === name)?.nextElementSibling as HTMLElement | undefined;
  const rows = () => [...host.querySelectorAll('table[aria-label="Runs"] tbody tr')];
  const focus = async () => { await act(async () => window.dispatchEvent(new Event("focus"))); await settle(); };
  return { host, went, asked, starts, timelines, statsAsked, button, click, tabs, fact, rows, focus };
}

describe("AgentPage overview and run workspace", () => {
  it("a held sign-in's poll never lands over a newer read: a slow answer that began first is dropped", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const base = agentFixture("lead-scorer");
      const held = { ...base, sign_ins: [{ key: "default", provider: "browserbase", state: "held", held_by: "run-1", verified_at: null, secret: { name: "browserbase sign-in", set: true, source: "sign-in", changed_at: "2026-11-05T08:00:00.000Z" } }] } as Agent;
      const done = { ...base, revision: "r2", sign_ins: [] } as Agent;
      let slow!: () => void;
      // Read 0 is the page's own; read 1 (the first poll) answers late with the held list; read 2 (the second poll) answers at once.
      const page = await open(held, { reads: (n) => n === 0 ? Promise.resolve(held) : n === 1 ? new Promise<Agent>((r) => { slow = () => r(held); }) : Promise.resolve(done) });
      const forgetting = () => page.host.querySelector('section[aria-label="Sign-ins"]');
      expect(forgetting()).toBeTruthy();
      await act(async () => { vi.advanceTimersByTime(HELD_POLL_MS); });
      await act(async () => { vi.advanceTimersByTime(HELD_POLL_MS); });
      for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
      expect(forgetting()).toBeNull();
      await act(async () => { slow(); });
      for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
      expect(forgetting()).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("a held sign-in's poll whose reads each outlast the interval still lands: the next tick never starves it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const base = agentFixture("lead-scorer");
      const held = { ...base, sign_ins: [{ key: "default", provider: "browserbase", state: "held", held_by: "run-1", verified_at: null, secret: { name: "browserbase sign-in", set: true, source: "sign-in", changed_at: "2026-11-05T08:00:00.000Z" } }] } as Agent;
      const done = { ...base, revision: "r2", sign_ins: [] } as Agent;
      const answers: ((a: Agent) => void)[] = [];
      // Read 0 is the page's own; every poll read stays open past the next tick.
      const page = await open(held, { reads: (n) => n === 0 ? Promise.resolve(held) : new Promise<Agent>((r) => { answers.push(r); }) });
      const forgetting = () => page.host.querySelector('section[aria-label="Sign-ins"]');
      expect(forgetting()).toBeTruthy();
      for (let i = 0; i < 3; i++) await act(async () => { vi.advanceTimersByTime(HELD_POLL_MS); });
      expect(answers.length).toBeGreaterThanOrEqual(2);
      await act(async () => { answers[0](done); });
      for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
      expect(forgetting()).toBeNull();
    } finally { vi.useRealTimers(); }
  });


  // Side by side, the agent's name stays put and its details scroll under it. jsdom lays nothing out, so this holds the
  // structure the scrolling comes from: the name outside the one scrolling box of the overview, every detail inside it.
  it("keeps the agent's name outside the overview's scrolling details, and the workspace scrolling by itself", async () => {
    const page = await open(agentFixture("invoice-checker"));
    const overview = page.host.querySelector<HTMLElement>('aside[aria-label="Agent overview"]')!;
    const details = overview.querySelector<HTMLElement>("[data-agent-details]")!;
    expect(details.className).toContain("lg:overflow-y-auto");
    // The scrollbar has a gutter of its own beside the cards (styles.css .scroll-quiet), reaching into the space between the columns.
    for (const c of ["scroll-quiet", "lg:-mr-4", "lg:pr-2.5"]) expect(details.className.split(" ")).toContain(c);
    expect(details.contains(overview.querySelector("h1"))).toBe(false);
    for (const inside of ['[aria-label="Current revision"]', '[aria-label="Agent configuration"]', '[aria-label="Live jobs"]']) expect(details.querySelector(inside), inside).not.toBeNull();
    expect(overview.parentElement!.className).toContain("lg:overflow-hidden");
    expect(page.host.querySelector('[aria-label="Agent workspace"]')!.className).toContain("lg:overflow-y-auto");
  });

  // A description of any length is accepted. Side by side the page does not scroll, so a name block as tall as its
  // description would push every detail out of reach: the block is held to half the column and the description scrolls
  // inside it, between the name and the id. (The measured version of this is the real-browser check in the pull request.)
  it("holds the name block to half the column and scrolls a long description inside it, the name and id outside that box", async () => {
    const agent = agentFixture("invoice-checker");
    const page = await open({ ...agent, definition: { ...agent.definition, description: "Checks invoices. ".repeat(400) } });
    const overview = page.host.querySelector<HTMLElement>('aside[aria-label="Agent overview"]')!;
    const heading = overview.querySelector<HTMLElement>("[data-agent-heading]")!;
    const description = heading.querySelector<HTMLElement>("[data-agent-description]")!;
    for (const c of ["lg:max-h-[50%]", "lg:flex", "lg:flex-col", "lg:shrink-0"]) expect(heading.className.split(" "), c).toContain(c);
    for (const c of ["scroll-quiet", "lg:min-h-7", "lg:overflow-y-auto"]) expect(description.className.split(" "), c).toContain(c);
    expect(description.querySelector("#agent-overview-description")?.textContent).toContain("Checks invoices.");
    // A word longer than the column wraps: the box shows nothing sideways.
    expect(description.querySelector("#agent-overview-description")!.className.split(" ")).toContain("break-words");
    expect(heading.contains(overview.querySelector("h1"))).toBe(true);
    expect(description.contains(overview.querySelector("h1"))).toBe(false);
    expect(description.textContent).not.toContain("invoice-checker");
    expect(heading.contains(overview.querySelector("[data-agent-details]"))).toBe(false);
  });

  it("says of each run why it stands as its word says, and no cost of one that waits to begin", async () => {
    const [first] = runsOf("invoice-checker");
    const none = { usd: 0, basis: "estimate", charge_state: null, cap_usd: null } as Run["cost"];
    const of = (run_id: string, over: Partial<Run>) => ({ ...first!, run_id, result: null, error: null, review: null, pending: undefined, ...over }) as Run;
    const page = await open(agentFixture("invoice-checker"), { runs: [
      of("r-cancelled", { status: "cancelled", state: "idle" }), of("r-queued", { status: "queued", state: "working", ended_at: null, cost: none }),
      of("r-paused", { kind: "workflow", status: "paused", state: "idle", ended_at: null }), of("r-done", { status: "completed", state: "idle" }),
    ] });
    const [cancelled, queued, paused, done] = page.rows().map((row) => row.textContent ?? "");
    expect(cancelled).toContain("It was cancelled.");
    expect(queued).toContain("It hasn't begun yet.");
    expect(queued).not.toContain("$0");
    expect(paused).toContain("No new step starts until somebody resumes it.");
    expect(done).not.toContain("It was");
  });

  it("keeps the agent overview beside a scoped runs table, with the run box over it and no transcript", async () => {
    const page = await open(agentFixture("invoice-checker"));
    expect(page.host.querySelector('aside[aria-label="Agent overview"] h1')?.textContent).toBe("Invoice checker");
    expect(page.host.querySelector('[aria-label="Agent workspace"] table[aria-label="Runs"]')).toBeTruthy();
    expect(page.fact("Harness")?.textContent, "the harness by its name, not its id").toBe("Pi");
    expect(page.fact("Harness")?.querySelector("[data-harness]")?.getAttribute("data-harness"), "with its icon").toBe("pi");
    expect(page.fact("Thinking")?.textContent).toBe("high");
    expect(page.fact("Revision")?.textContent).toBe("rev 3 of 3");
    expect(page.fact("Model")?.textContent).toBe(`${editorCaps.harnesses.find((h) => h.id === "pi")!.default_model} (default)`);
    expect(page.fact("Status")?.textContent).toBe("Active");
    // Run it here: the run box heads the workspace, over the tabs; nothing starts until Run.
    const box = page.host.querySelector('[aria-label="Agent workspace"] [data-run-here] section[aria-label="Start a run"]');
    expect(box).toBeTruthy();
    expect(box!.compareDocumentPosition(page.host.querySelector('[aria-label="Agent workspace"] table[aria-label="Runs"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(page.host.querySelector('section[aria-label="Latest run"]')).toBeNull();
    expect(page.timelines).not.toHaveBeenCalled();
    expect(page.starts).not.toHaveBeenCalled();
    expect(page.tabs()).toEqual(["Runs", "Versions", "Analytics"]);
    expect(page.asked).toEqual(["agent invoice-checker", "runs invoice-checker"]);
  });

  it("offers Edit through the coding menu, and runs here, with the coding agent and the playground the run box's second way", async () => {
    const page = await open(agentFixture("invoice-checker"));
    await page.click("Choose coding agent for Edit agent");
    expect(document.querySelector('a[role="menuitem"]')?.getAttribute("href")).toBe("#/playground?operation=edit-agent&agent=invoice-checker");
    await page.click("Choose coding agent for Edit agent");
    // No Run hand-off in the bar: the run box runs it, and hands it over on its second line.
    expect(page.button("Choose coding agent for Run agent")).toBeUndefined();
    const box = page.host.querySelector('[data-run-here]')!;
    expect([...box.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Run")).toBe(true);
    expect([...box.querySelectorAll("button")].some((b) => /Run with your coding agent/.test(b.textContent ?? ""))).toBe(true);
    expect(box.querySelector('a[href="#/playground?agent=invoice-checker"]')?.textContent).toBe("Open in API playground");
    expect(page.starts).not.toHaveBeenCalled();
    await page.click("Back");
    // Opened with no console page before it: Back puts its parent in its place.
    expect(location.hash).toBe("#/agents");
  });

  it("runs an existing agent from its own page in one action: type, Run, and its run's page opens", async () => {
    const page = await open(agentFixture("invoice-checker"));
    page.starts.mockResolvedValue({ status: 201, run: { run_id: "run_here_1" } });
    const box = page.host.querySelector<HTMLElement>("[data-run-here]")!;
    const message = box.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(message, "Check invoice INV-1"); message.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { [...box.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Run")!.click(); });
    for (let i = 0; i < 50 && !page.went.length; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(page.starts).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(page.starts.mock.calls[0])).toContain("Check invoice INV-1");
    expect(page.went).toEqual(["#/runs/run_here_1"]);
  });

  it("offers the server's global effort choices for a workflow in the run bar", async () => {
    const harnesses = [{ id: "pi", effort_levels: ["low"] }];
    const page = await open(agentFixture("lead-scorer"), { harnesses, efforts: ["low", "high"] });
    expect((await optionsOf(picker(page.host, "Effort")!)).map(o => o.value)).toEqual(["", "low", "high"]);
  });

  it("offers and sends the saved model's native effort from the run bar", async () => {
    const base = agentFixture("invoice-checker");
    const selected = { ...base, definition: { ...base.definition, model: "custom/model" } };
    const harnesses = [{ id: "pi", effort_levels: ["low"], model_effort_levels: { "custom/model": ["xhigh"] } }];
    const page = await open(selected, { harnesses });
    page.starts.mockResolvedValue({ status: 201, run: { run_id: "run_here_1" } });
    const field = picker(page.host, "Effort")!;
    expect((await optionsOf(field)).map(o => o.value)).toEqual(["", "xhigh"]);
    await pick(field, "xhigh");
    const message = page.host.querySelector<HTMLTextAreaElement>("[data-run-here] textarea")!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(message, "Check it."); message.dispatchEvent(new Event("input", { bubbles: true })); });
    await page.click("Run");
    expect(page.starts.mock.calls[0][1]).toEqual({ input: { content: "Check it." }, effort: "xhigh" });
  });

  it("links each row to the existing full run page, retaining effort, timing and partial cost", async () => {
    const runs = runsOf("invoice-checker");
    const unknown = { usd: null, basis: "estimate" as const, charge_state: null, cap_usd: null };
    const page = await open(agentFixture("invoice-checker"), { runs: [{ ...runs[0], effort: "high", cost: { ...unknown, so_far_usd: 0.07, unpriced: 1 } }, { ...runs[1], cost: unknown }] });
    expect(page.rows().map((r) => r.querySelector("a")?.getAttribute("href"))).toEqual(runs.slice(0, 2).map((r) => `#/runs/${encodeURIComponent(r.run_id)}`));
    expect(page.rows()[0].textContent).toContain("effort high");
    expect(page.rows()[0].textContent).toContain("$0.07 est. known · 1 not priced");
    expect(page.rows()[1].textContent).not.toMatch(/\$|Unknown|so far/);
    expect(page.rows()[0].querySelector('[title="How long it ran"]')).toBeTruthy();
  });

  it("shows configuration without turning the overview into an edit form", async () => {
    const agent = agentFixture("invoice-checker");
    const page = await open(agent);
    expect(page.fact("Tools")?.textContent).toContain(agent.definition.tools[0]);
    expect(page.host.querySelector("details pre")?.textContent).toBe(agent.definition.instructions);
    // The overview reads; the one box to type in is the run box's, in the workspace.
    expect(page.host.querySelector('aside[aria-label="Agent overview"] textarea')).toBeNull();
  });

  it("uses server live counts and links loaded live runs, excluding imported history", async () => {
    const base = runsOf("invoice-checker")[0];
    const live = { ...base, run_id: "live-session", status: "working" as const, ended_at: null, imported_from: null };
    const imported = { ...live, run_id: "imported-session", imported_from: { source: "codex" as const, session: "source-session" } };
    const page = await open({ ...agentFixture("invoice-checker"), runs: { count: 3, live: 1 } }, { runs: [live, imported] });
    expect(page.fact("Live jobs")?.textContent).toBe("1");
    expect([...page.host.querySelectorAll('[aria-label="Live jobs"] a')].map((a) => a.getAttribute("href"))).toEqual(["#/runs/live-session"]);
    expect(page.rows()[1].textContent).toContain("Imported history · codex");
  });

  it("does not claim zero live jobs when they are outside the loaded history", async () => {
    const page = await open({ ...agentFixture("invoice-checker"), runs: { count: 100, live: 2 } }, { runs: [], next: "older" });
    expect(page.fact("Live jobs")?.textContent).toBe("2");
    expect(page.host.querySelector('[aria-label="Live jobs"]')?.textContent).toContain("outside the loaded history");
  });

  it("shows an empty state that points to the page's own Run box when the agent runs here, never a Run agent button it hides", async () => {
    const page = await open({ ...agentFixture("invoice-checker"), runs: { count: 0, live: 0 } }, { runs: [] });
    expect(page.host.querySelector("[data-run-here]")).not.toBeNull();
    const empty = page.host.querySelector('section[aria-label="Agent run history"]')!.textContent!;
    expect(empty).toContain("No runs of this agent yet.");
    expect(empty).toContain("Start one from the Run box above.");
    expect(empty).not.toContain("Run agent");
    expect(page.fact("Live jobs")?.textContent).toBe("0");
  });

  it.each<[string, Partial<Agent["definition"]>]>([
    ["native", { native: { runtime: "claude-code", project: "/workspace/app", selector: { kind: "project" }, machine_id: "workstation", version: null, model: null, fingerprint: "abc", configuration: [], skills: [], mcp_servers: [], state: "ready", issues: [], connected: true, capabilities: { launch: true, learning: false, workflows: false, approval: "native", usage: true } } satisfies NativeBinding }],
    ["SDK", { sdk: { runtime: "external", platform: "OpenClaw" } }],
  ])("a %s agent's empty state still points to Run agent and its two destinations", async (_kind, binding) => {
    const base = agentFixture("invoice-checker");
    const page = await open({ ...base, runs: { count: 0, live: 0 }, definition: { ...base.definition, ...binding } }, { runs: [] });
    expect(page.host.querySelector("[data-run-here]")).toBeNull();
    expect(page.button("Choose coding agent for Run agent")).toBeTruthy();
    const empty = page.host.querySelector('section[aria-label="Agent run history"]')!.textContent!;
    expect(empty).toContain("No runs of this agent yet.");
    expect(empty).toContain("Choose Run agent to continue with your coding agent or the API playground.");
  });

  it("searches loaded agent runs without sending another request", async () => {
    const base = runsOf("invoice-checker")[0];
    const page = await open(agentFixture("invoice-checker"), { runs: [{ ...base, title: "Invoice one" }, { ...base, run_id: "two", title: "Customer two" }] });
    const input = page.host.querySelector('input[aria-label="Search this agent\'s runs"]')!;
    const search = (q: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, q);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await search("customer");
    expect(page.rows()).toHaveLength(1);
    expect(page.rows()[0].textContent).toContain("Customer two");
    // Each word typed, in any order, as the console's other filters match.
    await search("two customer");
    expect(page.rows().map((r) => r.textContent)).toEqual([expect.stringContaining("Customer two")]);
    expect(page.asked).toHaveLength(2);
  });

  it("the run box sends its files through the upload it is given: the demo's own store, never the server's", async () => {
    const upload = vi.fn<Upload>(() => new Promise(() => {}));
    const page = await open(agentFixture("invoice-checker"), { upload });
    const input = page.host.querySelector<HTMLInputElement>('[data-run-here] input[type="file"]')!;
    const picked = new File(["x"], "notes.txt", { type: "text/plain" });
    await act(async () => {
      Object.defineProperty(input, "files", { value: [picked], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(upload).toHaveBeenCalledOnce();
    expect(upload.mock.calls[0]![0]).toBe(picked);
  });

  it("the phone's one-line summary says each fact in words, the harness by its name", async () => {
    const page = await open(agentFixture("invoice-checker"));
    const summary = page.host.querySelector('button[aria-controls*="agent-facts"]')!.textContent!;
    expect(summary).not.toContain("[object Object]");
    expect(summary).toContain("Pi");
  });

  it("a native agent's one-line summary names its runtime in words, not as the icon it is drawn with", async () => {
    const native: NativeBinding = { runtime: "claude-code", project: "/workspace/app", selector: { kind: "project" }, machine_id: "workstation", version: null, model: null, fingerprint: "abc", configuration: [], skills: [], mcp_servers: [], state: "ready", issues: [], connected: true, capabilities: { launch: true, learning: false, workflows: false, approval: "native", usage: true } };
    const base = agentFixture("invoice-checker");
    const page = await open({ ...base, runs: { count: 0, live: 0 }, definition: { ...base.definition, native } }, { runs: [] });
    const summary = page.host.querySelector('button[aria-controls*="agent-facts"]')!.textContent!;
    expect(summary).toBe(`Ready to run · 0 · Claude Code · Native default · Project default · workstation · rev ${base.definition.version} of ${base.revisions}`);
  });

  it("preserves archival scope and makes no Run action for archived agents", async () => {
    const page = await open(archivedAgents()[0], { runs: [] });
    expect(page.fact("Status")?.textContent).toBe("Archived");
    expect(page.button("Choose coding agent for Run agent")).toBeUndefined();
    expect(page.asked[1]).toMatch(/ archived$/);
    await page.click("Choose coding agent for Ask about runs");
    expect(document.querySelector('a[role="menuitem"]')?.getAttribute("href")).toContain("archived=true");
    await page.click("Copy prompt");
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label="Prompt to copy"]')?.value).toContain("Current view: all statuses; archived runs.");
    await page.click("Close prompt");
    await page.click("Back");
    expect(location.hash).toBe("#/agents?archived=true");
  });
});

describe("AgentPage freshness and pagination", () => {
  it.each(["success", "run failure", "metadata failure"] as const)("keeps pagination disabled through a background refresh and metadata settlement: %s", async (outcome) => {
    const agent = agentFixture("invoice-checker");
    const base = runsOf("invoice-checker")[0];
    const first = { ...base, run_id: "first-page", title: "Loaded first row" };
    const refreshed = { ...first, title: "Refreshed first row" };
    const older = { ...base, run_id: "older-page", title: "Older row" };
    let finishRuns!: () => void, finishMetadata!: () => void, finishOlder!: () => void;
    const pendingRuns = new Promise<Page>((resolve, reject) => { finishRuns = () => outcome === "run failure" ? reject(new TypeError("Failed to fetch")) : resolve({ runs: [refreshed], next_cursor: "older" }); });
    const pendingMetadata = new Promise<Agent>((resolve, reject) => { finishMetadata = () => outcome === "metadata failure" ? reject(new TypeError("Failed to fetch")) : resolve(agent); });
    const pendingOlder = new Promise<Page>((resolve) => { finishOlder = () => resolve({ runs: [older], next_cursor: null }); });
    const cursors: (string | null)[] = [];
    let metadataReads = 0;
    const page = await open(agent, {
      agentRead: () => metadataReads++ === 0 ? Promise.resolve(agent) : pendingMetadata,
      read: async (cursor) => {
        cursors.push(cursor);
        return cursor ? pendingOlder : cursors.length === 1 ? { runs: [first], next_cursor: "older" } : pendingRuns;
      },
    });
    expect(page.button("Load more").disabled).toBe(false);
    await page.focus();
    expect(cursors).toEqual([null, null]);
    expect(page.button("Refresh agent").disabled).toBe(true);
    expect(page.rows()[0].textContent).toContain("Loaded first row");
    expect(page.button("Load more").disabled).toBe(true);
    await page.click("Load more");
    expect(cursors).toEqual([null, null]);

    await act(async () => finishRuns()); await settle();
    expect(page.rows()).toHaveLength(1);
    expect(page.rows()[0].textContent).toContain(outcome === "run failure" ? "Loaded first row" : "Refreshed first row");
    expect(page.button("Load more").disabled).toBe(true);
    expect(page.button("Refresh agent").disabled).toBe(true);
    await page.click("Load more");
    expect(cursors).toEqual([null, null]);

    await act(async () => finishMetadata()); await settle();
    expect(page.button("Load more").disabled).toBe(false);
    expect(page.button("Refresh agent").disabled).toBe(false);
    if (outcome === "run failure") expect(page.host.textContent).toContain("The runs could not be read.");
    else if (outcome === "metadata failure") expect(page.host.textContent).toContain("Couldn't refresh this agent.");
    else expect(page.host.querySelector('[role="alert"]')).toBeNull();

    await page.click("Load more");
    expect(cursors).toEqual([null, null, "older"]);
    expect(page.button("Loading").disabled).toBe(true);
    await page.click("Loading");
    expect(cursors).toEqual([null, null, "older"]);
    await act(async () => finishOlder()); await settle();
    expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual(["#/runs/first-page", "#/runs/older-page"]);
    expect(page.button("Load more")).toBeUndefined();
    expect(page.starts).not.toHaveBeenCalled();
  });

  it("refreshes the revision and runs when returning from a coding agent, without executing anything", async () => {
    const original = agentFixture("invoice-checker");
    const base = runsOf("invoice-checker")[0];
    let returned = false;
    const page = await open(original, {
      agentRead: async () => returned ? { ...original, revisions: 4, definition: { ...original.definition, version: 4, model: "configured/model" }, runs: { count: 1, live: 1 } } : original,
      read: async () => ({ runs: returned ? [{ ...base, title: "New live job", status: "working", ended_at: null }] : [], next_cursor: null }),
    });
    returned = true; await page.focus();
    expect(page.fact("Revision")?.textContent).toBe("rev 4 of 4");
    expect(page.fact("Model")?.textContent).toBe("configured/model");
    expect(page.fact("Live jobs")?.textContent).toBe("1");
    expect(page.rows()[0].textContent).toContain("New live job");
    expect(page.starts).not.toHaveBeenCalled();
  });

  it("polls while visible and keeps every loaded page after refresh", async () => {
    vi.useFakeTimers();
    const runs = runsOf("invoice-checker");
    const page = await open(agentFixture("invoice-checker"), { read: async (cursor) => cursor ? { runs: runs.slice(1, 3), next_cursor: null } : { runs: runs.slice(0, 1), next_cursor: "older" } });
    await page.click("Load more");
    expect(page.rows()).toHaveLength(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); }); await settle();
    expect(page.rows()).toHaveLength(3);
    expect(page.asked.slice(-3)).toEqual(["agent invoice-checker", "runs invoice-checker", "runs invoice-checker after older"]);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const readCount = page.asked.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(page.asked).toHaveLength(readCount);
  });

  it("refreshes through the oldest loaded run when new arrivals shift the pages", async () => {
    const base = runsOf("invoice-checker")[0];
    const run = (number: number): Run => ({ ...base, run_id: `run-${number}`, title: `Job ${number}`, status: number === 3 || number === 4 ? "working" : "completed", ended_at: number === 3 || number === 4 ? null : base.ended_at });
    let listed = [6, 5, 4, 3, 2, 1].map(run);
    const cursors: (string | null)[] = [];
    const page = await open(agentFixture("invoice-checker"), { read: async (cursor) => {
      cursors.push(cursor);
      const start = Number(cursor ?? 0), end = start + 2;
      return { runs: listed.slice(start, end), next_cursor: end < listed.length ? String(end) : null };
    } });
    await page.click("Load more");
    expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual([6, 5, 4, 3].map((id) => `#/runs/run-${id}`));
    listed = [run(7), ...listed.map((item) => item.run_id === "run-4" ? { ...item, status: "completed" as const, ended_at: base.ended_at } : item)];
    cursors.length = 0;
    await page.focus();
    expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual([7, 6, 5, 4, 3, 2].map((id) => `#/runs/run-${id}`));
    expect(cursors).toEqual([null, "2", "4"]);
    expect(page.rows().find((row) => row.querySelector('a[href="#/runs/run-4"]'))?.textContent).toContain("Resting");
    expect([...page.host.querySelectorAll('[aria-label="Live jobs"] a')].map((link) => link.getAttribute("href"))).toEqual(["#/runs/run-3"]);
    await page.click("Load more");
    expect(cursors.at(-1)).toBe("6");
    expect(page.rows()).toHaveLength(7);
  });

  it("keeps the loaded history when a shifted refresh fails before reaching its old boundary", async () => {
    const base = runsOf("invoice-checker")[0];
    let listed: Run[] = [6, 5, 4, 3, 2, 1].map((number) => ({ ...base, run_id: `run-${number}`, title: `Job ${number}` }));
    let fail = false;
    const page = await open(agentFixture("invoice-checker"), { read: async (cursor) => {
      if (cursor === "4" && fail) throw new TypeError("Failed to fetch");
      const start = Number(cursor ?? 0), end = start + 2;
      return { runs: listed.slice(start, end), next_cursor: end < listed.length ? String(end) : null };
    } });
    await page.click("Load more");
    listed = [{ ...base, run_id: "run-7", title: "Job 7" }, ...listed];
    fail = true;
    await page.focus();
    expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual([6, 5, 4, 3].map((id) => `#/runs/run-${id}`));
    expect(page.host.querySelector('[role="alert"]')?.textContent).toContain("The runs could not be read.");
    fail = false;
    await page.focus();
    expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual([7, 6, 5, 4, 3, 2].map((id) => `#/runs/run-${id}`));
    expect(page.host.querySelector('[role="alert"]')).toBeNull();
  });

  it("reads on past a page the server cut short, or left empty, and a refresh whose pages are cut short reads on to the oldest run shown", async () => {
    const base = runsOf("invoice-checker")[0];
    const listed: Run[] = [6, 5, 4, 3, 2, 1].map((number) => ({ ...base, run_id: `run-${number}`, title: `Job ${number}`, created_at: new Date(Date.UTC(2026, 0, 1, 0, number)).toISOString() }));
    // How many runs the page at each offset holds: a server that builds its runs again ends a page early, with a cursor.
    let sizes: Record<number, number> = { 0: 3, 3: 1, 4: 0 };
    const page = await open(agentFixture("invoice-checker"), { read: async (cursor) => {
      const start = Number(cursor ?? 0), size = sizes[start] ?? 3, end = start + (size || 1);
      return { runs: listed.slice(start, start + size), next_cursor: end < listed.length ? String(end) : null };
    } });
    const shown = () => page.rows().map((row) => row.querySelector("a")?.getAttribute("href")?.replace("#/runs/run-", ""));
    expect(shown()).toEqual(["6", "5", "4"]);
    await page.click("Load more");
    expect(shown()).toEqual(["6", "5", "4", "3"]);
    await page.click("Load more");
    expect(shown()).toEqual(["6", "5", "4", "3"]);
    await page.click("Load more");
    expect(shown()).toEqual(["6", "5", "4", "3", "1"]);
    expect(page.button("Load more")).toBeUndefined();
    sizes = { 0: 1, 1: 1, 2: 1, 3: 1, 4: 1 };
    listed.splice(4, 1);
    listed.unshift({ ...base, run_id: "run-7", title: "Job 7", created_at: new Date(Date.UTC(2026, 0, 1, 0, 7)).toISOString() });
    await page.focus();
    expect(shown()).toEqual(["7", "6", "5", "4", "3", "1"]);
    expect(page.host.querySelector('[role="alert"]')).toBeNull();
  });

  it("stops at the old time boundary when its run was archived, without loading the rest of history", async () => {
    const base = runsOf("invoice-checker")[0];
    let listed: Run[] = Array.from({ length: 20 }, (_, i) => ({ ...base, run_id: `run-${20 - i}`, title: `Job ${20 - i}`, created_at: new Date(Date.UTC(2026, 0, 1, 0, 20 - i)).toISOString(), status: "working", ended_at: null }));
    const cursors: (string | null)[] = [];
    const page = await open(agentFixture("invoice-checker"), { read: async (cursor) => {
      cursors.push(cursor);
      const start = Number(cursor ?? 0), end = start + 2;
      return { runs: listed.slice(start, end), next_cursor: end < listed.length ? String(end) : null };
    } });
    await page.click("Load more");
    expect(page.rows()).toHaveLength(4);
    listed = listed.filter((run) => run.run_id !== "run-17").map((run) => run.run_id === "run-18" ? { ...run, status: "completed", ended_at: base.ended_at } : run);
    for (let refresh = 0; refresh < 2; refresh++) {
      cursors.length = 0; await page.focus();
      expect(cursors).toEqual([null, "2"]);
      expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual([20, 19, 18, 16].map((id) => `#/runs/run-${id}`));
      expect(page.host.querySelector('[role="alert"]')).toBeNull();
    }
    expect(page.rows()[2].textContent).toContain("Resting");
    expect([...page.host.querySelectorAll('[aria-label="Live jobs"] a')].map((link) => link.getAttribute("href"))).not.toContain("#/runs/run-17");
    await page.click("Load more");
    expect(cursors.at(-1)).toBe("4");
    expect(page.rows()).toHaveLength(6);
  });

  it.each(["tied", "unknown"])("bounds refresh for a missing run with %s timestamps and lets the user reload the latest page", async (ordering) => {
    const base = runsOf("invoice-checker")[0];
    const ids = ["z", "a", "m", "q", ...Array.from({ length: 16 }, (_, i) => `older-${i}`)];
    let listed: Run[] = ids.map((id) => ({ ...base, run_id: id, title: id, created_at: ordering === "unknown" ? "unknown" : base.created_at }));
    const cursors: (string | null)[] = [];
    const page = await open(agentFixture("invoice-checker"), { read: async (cursor) => {
      cursors.push(cursor);
      const start = Number(cursor ?? 0), end = start + 2;
      return { runs: listed.slice(start, end), next_cursor: end < listed.length ? String(end) : null };
    } });
    await page.click("Load more");
    // Legacy servers break equal timestamps by insertion order, not the public run id.
    cursors.length = 0; await page.focus();
    expect(cursors).toEqual([null, "2"]);
    expect(page.rows()).toHaveLength(4);
    listed = listed.filter((run) => run.run_id !== "q");
    for (let refresh = 0; refresh < 2; refresh++) {
      cursors.length = 0;
      if (refresh) await page.click("Try again"); else await page.focus();
      expect(cursors).toEqual([null, "2", "4"]);
      expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual(["z", "a", "m", "q"].map((id) => `#/runs/${id}`));
      expect(page.host.querySelector('[role="alert"]')?.textContent).toContain("Previous runs are still shown");
    }
    cursors.length = 0; await page.click("Reload latest runs");
    expect(cursors).toEqual([null]);
    expect(page.rows()).toHaveLength(2);
    expect(page.host.querySelector('[role="alert"]')).toBeNull();
    expect(page.button("Reload latest runs")).toBeUndefined();
    await page.click("Load more");
    expect(cursors.at(-1)).toBe("2");
    expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual(["z", "a", "m", "older-0"].map((id) => `#/runs/${id}`));
  });

  it("can explicitly reset history when an arrival burst moves the existing boundary beyond the refresh budget", async () => {
    const base = runsOf("invoice-checker")[0];
    const run = (id: number): Run => ({ ...base, run_id: `run-${id}`, title: `Job ${id}`, created_at: new Date(Date.UTC(2026, 0, 1, 0, id)).toISOString() });
    let listed = [4, 3, 2, 1].map(run);
    const cursors: (string | null)[] = [];
    const page = await open(agentFixture("invoice-checker"), { read: async (cursor) => {
      cursors.push(cursor);
      const start = Number(cursor ?? 0), end = start + 2;
      return { runs: listed.slice(start, end), next_cursor: end < listed.length ? String(end) : null };
    } });
    await page.click("Load more");
    listed = [8, 7, 6, 5, 4, 3, 2, 1].map(run);
    cursors.length = 0; await page.focus();
    expect(cursors).toEqual([null, "2", "4"]);
    expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual([4, 3, 2, 1].map((id) => `#/runs/run-${id}`));
    cursors.length = 0; await page.click("Reload latest runs");
    expect(cursors).toEqual([null]);
    expect(page.rows().map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual([8, 7].map((id) => `#/runs/run-${id}`));
    expect(page.host.querySelector('[role="alert"]')).toBeNull();
    await page.click("Load more");
    expect(cursors.at(-1)).toBe("2");
    expect(page.rows()).toHaveLength(4);
  });

  it("retains loaded rows on a failed next page and allows retry", async () => {
    const runs = runsOf("invoice-checker"); let fails = true;
    const page = await open(agentFixture("invoice-checker"), { read: async (cursor) => {
      if (cursor && fails) throw new ClientError(400, "invalid_cursor", "cursor expired");
      return cursor ? { runs: runs.slice(1, 2), next_cursor: null } : { runs: runs.slice(0, 1), next_cursor: "older" };
    } });
    await page.click("Load more");
    expect(page.rows()).toHaveLength(1);
    expect(page.host.textContent).toContain("More runs could not be read.");
    fails = false; await page.click("Load more");
    expect(page.rows()).toHaveLength(2);
  });

  it("shows refreshed metadata errors without losing the loaded agent or runs", async () => {
    let fails = false; const agent = agentFixture("invoice-checker");
    const page = await open(agent, { agentRead: async () => { if (fails) throw new TypeError("Failed to fetch"); return agent; } });
    fails = true; await page.focus();
    expect(page.host.querySelector("h1")?.textContent).toBe("Invoice checker");
    expect(page.rows().length).toBeGreaterThan(0);
    expect(page.host.textContent).toContain("Couldn't refresh this agent.");
  });

  it("loads normally under StrictMode without a stale response hiding the table", async () => {
    const page = await open(agentFixture("invoice-checker"), { strict: true });
    expect(page.rows()).toHaveLength(runsOf("invoice-checker").length);
    expect(page.starts).not.toHaveBeenCalled();
  });
});

describe("AgentPage model, capabilities and supported tabs", () => {
  it("keeps key-free observation available and gives setup guidance only for a known missing model default", async () => {
    const page = await open(agentFixture("invoice-checker"), { harnesses: [{ id: "pi", available: true, default_model: null }] });
    expect(page.host.querySelector('a[href="#/settings/keys"]')?.textContent).toContain("Set up models");
    expect(page.button("Choose coding agent for Edit agent").disabled).toBe(false);
    expect(page.host.querySelector('[data-run-here] section[aria-label="Start a run"]')).toBeTruthy();
    expect(page.rows().length).toBeGreaterThan(0);
    expect(page.starts).not.toHaveBeenCalled();
  });

  it("does not claim an explicit model needs setup just because the harness has no default", async () => {
    const base = agentFixture("invoice-checker");
    const page = await open({ ...base, definition: { ...base.definition, model: "anthropic/configured-model" } }, { harnesses: [{ id: "pi", available: true, default_model: null }] });
    expect(page.fact("Model")?.textContent).toBe("anthropic/configured-model");
    expect(page.host.querySelector('a[href="#/settings/keys"]')).toBeNull();
  });

  it("keeps the gateway's route prefix out of the displayed model, with the full id in its title", async () => {
    const page = await open(agentFixture("invoice-checker"), { models: { default: "agent-model/gpt-6-luna", source: "gateway", route_prefix: "agent-model" } });
    expect(page.fact("Model")?.textContent).toBe("gpt-6-luna (default)");
    expect(page.fact("Model")?.title).toBe("agent-model/gpt-6-luna");
  });

  it("shows each harness's gateway default without leaking the pi default into Claude", async () => {
    const base = agentFixture("invoice-checker");
    const models = { default: "agent-model/gpt-6-luna", source: "gateway", route_prefix: "agent-model" };
    const harnesses = [{ id: "pi", default_model: "agent-model/gpt-6-luna" }, { id: "claude-agent", default_model: null }, { id: "codex", default_model: "agent-model/gpt-6-luna" }];
    const codex = await open({ ...base, definition: { ...base.definition, harness: "codex" } }, { models, harnesses });
    expect(codex.fact("Model")?.textContent).toBe("gpt-6-luna (default)");
    expect(codex.fact("Model")?.title).toBe("agent-model/gpt-6-luna");
    const claude = await open({ ...base, definition: { ...base.definition, harness: "claude-agent" } }, { models, harnesses });
    expect(claude.fact("Model")?.textContent).toBe("none yet: add a model key in Settings → Model keys");
  });

  it("shows no fictional default for Claude when an older gateway only names its global model", async () => {
    const base = agentFixture("invoice-checker");
    const page = await open({ ...base, definition: { ...base.definition, harness: "claude-agent" } }, { models: { default: "agent-model/gpt-6-luna", source: "gateway", route_prefix: "agent-model" } });
    expect(page.fact("Model")?.textContent).toBe("none yet: add a model key in Settings → Model keys");
    expect(page.host.textContent).not.toContain("gpt-6-luna");
  });

  it("uses the selected harness's default instead of the pi fallback", async () => {
    const base = agentFixture("invoice-checker");
    const page = await open({ ...base, definition: { ...base.definition, harness: "claude-agent" } }, { harnesses: [{ id: "pi", default_model: "pi-model" }, { id: "claude-agent", default_model: null }] });
    expect(page.fact("Model")?.textContent).toBe("none yet: add a model key in Settings → Model keys");
  });

  it("explains a disabled harness while keeping its definition and history readable", async () => {
    const base = agentFixture("invoice-checker");
    const page = await open({ ...base, definition: { ...base.definition, harness: "codex" } }, { harnesses: [{ id: "codex", available: false, reason: "codex is not installed." }] });
    expect(page.host.querySelector('[aria-label="Harness not available"]')?.textContent).toBe("Codex doesn't run on this server: codex is not installed.");
    expect(page.rows().length).toBeGreaterThan(0);
  });

  it("says once what a harness that needs a key lacks: its banner, never the model blocker in the same words again", async () => {
    const base = agentFixture("invoice-checker");
    const reason = "No model yet: add a model key in Settings → Model keys.";
    const page = await open(
      { ...base, definition: { ...base.definition, harness: "pi", model: undefined }, run_blockers: { message: reason, fields: [{ field: "definition.model", reason: "not_set_up_here", message: reason }] } },
      { harnesses: [{ id: "pi", available: false, default_model: null, reason, needs: ["key"] }] },
    );
    expect(page.host.querySelector('[aria-label="Harness not available"]')?.textContent).toBe(`Pi doesn't run on this server: ${reason}`);
    expect(page.host.querySelector('[aria-label="Runs refused"]')).toBeNull();
  });

  it("a model blocker in other words than the harness's banner is still said: only the banner's own words are not said twice", async () => {
    const base = agentFixture("invoice-checker");
    const reason = "No model yet: add a model key in Settings → Model keys.";
    const own = "anthropic/claude-sonnet-5-5 needs ANTHROPIC_API_KEY: add it in Settings → Model keys.";
    const page = await open(
      { ...base, definition: { ...base.definition, harness: "pi", model: "anthropic/claude-sonnet-5-5" }, run_blockers: { message: own, fields: [{ field: "definition.model", reason: "not_set_up_here", message: own }] } },
      { harnesses: [{ id: "pi", available: false, default_model: null, reason, needs: ["key"] }] },
    );
    expect(page.host.querySelector('[aria-label="Harness not available"]')?.textContent).toBe(`Pi doesn't run on this server: ${reason}`);
    expect(page.host.querySelector('[aria-label="Runs refused"]')?.textContent).toContain(own);
  });

  it("shows a workflow's read-only graph and no fictional per-agent model", async () => {
    const page = await open(agentFixture("lead-scorer"), { tab: "workflow" });
    expect(page.tabs()).toEqual(["Runs", "Versions", "Workflow", "Analytics"]);
    expect(page.fact("Harness")).toBeUndefined();
    expect(page.fact("Model")).toBeUndefined();
    expect(page.host.querySelector('[role="tabpanel"]')?.getAttribute("aria-label")).toBe("Workflow");
    expect(page.host.querySelector('[aria-label="The workflow\'s graph"]')).toBeTruthy();
    await page.click("Choose coding agent for Edit workflow");
    expect(document.querySelector('a[role="menuitem"]')?.getAttribute("href")).toBe("#/playground?operation=edit-agent&agent=lead-scorer");
  });

  it("only offers Learning when supported and never invents Files or telemetry tabs", async () => {
    const page = await open(agentFixture("invoice-checker"), { learning: "on" });
    expect(page.tabs()).toEqual(["Runs", "Versions", "Learning", "Analytics"]);
    expect(page.tabs()).not.toContain("Files");
    await page.click("Learning");
    expect(page.went).toEqual(["#/agents/invoice-checker/learning"]);
  });

  it("refreshes scoped analytics when the Analytics tab opens", async () => {
    const page = await open(agentFixture("invoice-checker"), { tab: "analytics" });
    expect(page.host.querySelector('[role="tabpanel"]')?.getAttribute("aria-label")).toBe("Analytics");
    expect(page.statsAsked).toHaveLength(2);
    expect(page.statsAsked[0]).toMatch(/^stats invoice-checker from \d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    expect(page.host.textContent).toContain("Success by harness and effort");
  });

  it("falls back to Runs when the server cannot provide analytics", async () => {
    const page = await open(agentFixture("invoice-checker"), { tab: "analytics", stats: async () => { throw new Error("unsupported"); } });
    expect(page.tabs()).toEqual(["Runs", "Versions"]);
    expect(page.rows().length).toBeGreaterThan(0);
  });

  it("uses the server's execution place", async () => {
    const base = agentFixture("invoice-checker");
    const page = await open({ ...base, definition: { ...base.definition, place: { mode: "sandbox", box: "docker" } } });
    expect(page.fact("Runs")?.textContent).toBe("In a docker box");
  });

  it("explains failed agent reads and links missing agents back to the list", async () => {
    const missing = await open(agentFixture("invoice-checker"), { agentError: new ClientError(404, "agent_not_found", "no agent invoice-checker") });
    expect(missing.host.querySelector('[role="alert"]')?.textContent).toContain("No agent with this id.");
    expect(missing.host.querySelector('a[href="#/agents"]')?.textContent).toBe("Open the agents list");
    const offline = await open(agentFixture("invoice-checker"), { agentError: new TypeError("Failed to fetch") });
    expect(offline.host.querySelector('[role="alert"]')?.textContent).toContain("Can't reach agentrun-serve.");
  });

  it("retains encoded agent routes, including the reserved new id", () => {
    expect(agentHash("folder/agent", "runs")).toBe("#/agents/folder%2Fagent/runs");
    expect(agentHash("new")).toBe("#/agents/new/runs");
  });
});

// An agent on the server's ChatGPT plan says so where its model shows: its own plan model, or the plan's model the server
// names as its harness's default (D5 keeps the plan the default when signed in), in the Model picker's words.
describe("AgentPage, the model on a ChatGPT plan", () => {
  const signedIn = [{ id: "pi", default_model: "chatgpt/gpt-6.1-sol" }, { id: "codex", default_model: "chatgpt/gpt-6.1-sol" }, { id: "claude-agent", default_model: "anthropic/claude-x" }];
  const on = (harness: string, model?: string): Agent => {
    const a = agentFixture("invoice-checker");
    const { model: _m, ...definition } = a.definition;
    return { ...a, definition: { ...definition, harness, ...(model ? { model } : {}) } };
  };
  const modelOf = (page: Awaited<ReturnType<typeof open>>) => [...page.host.querySelectorAll("dt")].find((t) => t.textContent === "Model")!.nextElementSibling as HTMLElement;
  it("an agent whose model is chatgpt/<id> reads \"<id> · on your ChatGPT plan\", the full id in its title", async () => {
    const page = await open(on("claude-agent", "chatgpt/gpt-6-luna"), { harnesses: signedIn });
    expect([modelOf(page).textContent, modelOf(page).title]).toEqual(["gpt-6-luna · on your ChatGPT plan", "chatgpt/gpt-6-luna"]);
  });
  it("an agent naming no model, on a harness whose default here is the plan's, reads the same, as the default", async () => {
    const codex = await open(on("codex"), { harnesses: signedIn });
    expect([modelOf(codex).textContent, modelOf(codex).title]).toEqual(["gpt-6.1-sol · on your ChatGPT plan (default)", "chatgpt/gpt-6.1-sol"]);
    act(() => roots.pop()?.unmount());
    // A harness whose default is a key's model says nothing of the plan.
    const claude = await open(on("claude-agent"), { harnesses: signedIn });
    expect(modelOf(claude).textContent).toBe("anthropic/claude-x (default)");
  });
  it("an agent pinned to a key's model says nothing of the plan, though the server is signed in", async () => {
    const page = await open(on("codex", "openai/gpt-6.1-sol"), { harnesses: signedIn });
    expect(modelOf(page).textContent).toBe("openai/gpt-6.1-sol");
  });
});


describe("AgentPage current server settings", () => {
  it("keeps the server's save warnings beside the inspected configuration without starting work", async () => {
    const page = await open({ ...agentFixture("invoice-checker"), warnings: [
      { field: "tools", reason: "not_set_up_here", message: "Some grant endpoints were left out." },
      { field: "model", reason: "not_set_up_here", message: "This model is not available on this host." },
    ] });
    const warnings = page.host.querySelector('[role="status"][aria-label="Save warnings"]');
    expect(warnings).not.toBeNull();
    expect(warnings!.closest('[aria-label="Agent overview"]')).not.toBeNull();
    expect([...warnings!.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "tools Some grant endpoints were left out.",
      "model This model is not available on this host.",
    ]);
    expect(page.starts).not.toHaveBeenCalled();
    expect(page.timelines).not.toHaveBeenCalled();
  });
  it("shows whether this agent runs unattended", async () => {
    const base = agentFixture("invoice-checker");
    const unattended = await open({ ...base, definition: { ...base.definition, approvals: "never" } });
    expect(unattended.host.textContent).toContain("Unattended");
    const interactive = await open({ ...base, definition: { ...base.definition, approvals: "ask" } });
    expect(interactive.host.textContent).not.toContain("Unattended");
  });

  it("resolves the server default computer without overriding an explicit place, the browser beside a shell tool included", async () => {
    const fixture = agentFixture("invoice-checker");
    const base = { ...fixture, definition: { ...fixture.definition, tools: ["read", "bash"] } };
    const places: Places = { modes: ["runner", "sandbox"], boxes: [{ id: "docker", available: true }], defaultPlace: { mode: "sandbox", box: "docker" } };
    expect((await open(base, { places })).fact("Runs")?.textContent).toBe("In a docker box (server default)");
    // Tools that need no shell run on the runner, where the server puts them.
    const plain = { ...fixture, definition: { ...fixture.definition, tools: ["read"] } };
    expect((await open(plain, { places })).fact("Runs")?.textContent).toBe("On the server (server default)");
    const browser = { ...base, definition: { ...base.definition, tools: ["browser"] } };
    expect((await open(browser, { places })).fact("Runs")?.textContent).toBe("On the server (server default)");
    // A shell tool and the browser: the box, the browser running beside it (before, the browser kept the agent on the server).
    const both = { ...base, definition: { ...base.definition, tools: ["bash", "browser"] } };
    expect((await open(both, { places })).fact("Runs")?.textContent).toBe("In a docker box (server default)");
    const explicit = { ...base, definition: { ...base.definition, place: { mode: "runner" as const } } };
    expect((await open(explicit, { places })).fact("Runs")?.textContent).toBe("On the server");
  });

  it("on a server with no default place, an agent that names no place and a shell tool says it has none, never that it runs on the server", async () => {
    const fixture = agentFixture("invoice-checker");
    const places: Places = { modes: ["runner", "sandbox"], boxes: [{ id: "docker", available: false, reason: "fixture: no docker" }], defaultPlace: null };
    const shell = { ...fixture, definition: { ...fixture.definition, tools: ["read", "bash"] } };
    expect((await open(shell, { places })).fact("Runs")?.textContent).toBe("No place yet: choose a box, or On the server");
    const plain = { ...fixture, definition: { ...fixture.definition, tools: ["read"] } };
    expect((await open(plain, { places })).fact("Runs")?.textContent).toBe("On the server (server default)");
  });

  it("opens the requested tab from the keyboard and names its panel", async () => {
    const page = await open(agentFixture("invoice-checker"));
    const first = page.host.querySelector<HTMLButtonElement>('[role="tab"]')!;
    await act(async () => first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(page.went).toEqual(["#/agents/invoice-checker/versions"]);
    const panel = page.host.querySelector('[role="tabpanel"]')!;
    expect(panel.getAttribute("aria-labelledby")).toBe(first.id);
  });
});
