import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAME_LINE, NEW_ROWS, PHONE_NEW, SchedulesPage, type ScheduleView } from "./Schedules";
import { buttonVariants } from "@/components/ui/button";
import { createClient } from "@/lib/client";
import type { Firing, Trigger } from "@/lib/v2";
import { optionsOf, pick, picker, valueOf } from "@/test/picker";
import { expectPinnedBar } from "@/test/pageFrame";

// Schedules (serve's trigger/1): the list, the form that makes or edits one with the server's 422 under the field it
// names, and one schedule's page: pause, resume, edit, delete, run now (once per click), and its firings.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NIGHTLY: Trigger = {
  id: "trg_1", name: "nightly triage", enabled: true, source: { kind: "schedule", cron: "30 1 * * *", timezone: "America/Los_Angeles" },
  target: { kind: "start_run", agent_id: "triage", input: { content: "Triage last night's issues." }, max_cost_usd: 2 },
  catchup_window_s: 300, max_active_runs: null, failures_in_a_row: 0, disabled: null, last_run_id: null,
  created_at: "2026-11-04T00:00:00Z", updated_at: "2026-11-04T00:00:00Z", next_at: "2026-11-05T09:30:00Z",
  last_firing: { key: "fir_a", by: "schedule", nominal_at: "2026-11-04T09:30:00Z", status: "skipped", at: "2026-11-04T09:30:01Z", run_id: null, reason: "The last run is still working.", error: null },
};
const firing = (over: Partial<Firing>): Firing => ({ key: "fir_x", by: "schedule", nominal_at: "2026-11-04T09:30:00Z", status: "started", at: "2026-11-04T09:30:01Z", run_id: null, reason: null, error: null, ...over });
const AGENTS = [
  { agent_id: "triage", kind: "agentic", definition: { name: "Triage" }, archived_at: null },
  // An agent whose tools ask (GET /v2/agents/{id}'s `tools`, each with the permission in force): a run of it waits at them.
  { agent_id: "mailer", kind: "agentic", definition: { name: "Mailer" }, archived_at: null, tools: [{ name: "send_email", permission: "ask" }, { name: "read_email", permission: "allow" }, { name: "create_issue_comment", permission: "ask" }] },
  { agent_id: "flow", kind: "workflow", definition: { name: "Refund flow" }, archived_at: null },
  // An agent with a default cap per run (definition.max_cost_usd): a schedule on it may leave its own cap out.
  { agent_id: "story", kind: "agentic", definition: { name: "Story", max_cost_usd: 0.5 }, archived_at: null },
];

type Call = { method: string; path: string; body: unknown; key: string | null };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refuse = (fields: { field: string; reason: string; message: string }[]) => json(422, { error: { code: "input_invalid", message: fields[0].message, retryable: false, fields } });

/** A server with `triggers` and their `firings`: a create or an edit answers `write` when given, else takes it; a run
 *  now answers once `release` is called (so a second click lands while the first is out). While `hold.on`, a read of a
 *  schedule or its firings answers as things stood when it was asked, but only once `releaseHeld` is called: a late,
 *  stale background read. */
function server({ triggers = [NIGHTLY], firings = {} as Record<string, Firing[]>, write, agents = AGENTS }: { triggers?: Trigger[]; firings?: Record<string, Firing[]>; write?: (call: Call) => Response | undefined; agents?: unknown[] } = {}) {
  const calls: Call[] = [];
  let release: () => void = () => {};
  const hold = { on: false };
  const held: (() => void)[] = [];
  const later = async (answer: Response) => { await new Promise<void>((r) => held.push(r)); return answer; };
  const fetch = (async (url: string, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", path: new URL(String(url), "http://serve.test").pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined, key: new Headers(init?.headers).get("idempotency-key") };
    calls.push(call);
    const m = /^\/v2\/triggers\/([^/]+)(\/fire|\/firings)?$/.exec(call.path);
    if (call.path === "/v2/agents") return json(200, { agents, next_cursor: null });
    const agentRead = /^\/v2\/agents\/([^/]+)$/.exec(call.path);
    if (agentRead) { const a = (agents as typeof AGENTS).find((x) => x.agent_id === decodeURIComponent(agentRead[1])); return a ? json(200, a) : json(404, { error: { code: "not_found", message: "no agent", retryable: false } }); }
    if (call.path === "/v2/triggers" && call.method === "GET") return json(200, { triggers });
    if (call.path === "/v2/triggers" && call.method === "POST") {
      const answer = write?.(call);
      if (answer) return answer;
      const made = { ...NIGHTLY, ...(call.body as Partial<Trigger>), id: "trg_new", last_firing: null };
      triggers.push(made);
      return json(201, made);
    }
    if (m && !m[2]) {
      const t = triggers.find((x) => x.id === decodeURIComponent(m[1]));
      if (!t) return json(404, { error: { code: "not_found", message: "no trigger", retryable: false } });
      if (call.method === "PATCH") {
        const answer = write?.(call);
        if (answer) return answer;
        Object.assign(t, call.body);
        return json(200, t);
      }
      if (call.method === "DELETE") { triggers.splice(triggers.indexOf(t), 1); return new Response(null, { status: 204 }); }
      return hold.on ? later(json(200, t)) : json(200, t);
    }
    if (m?.[2] === "/firings") { const answer = json(200, { firings: firings[decodeURIComponent(m[1])] ?? [] }); return hold.on ? later(answer) : answer; }
    if (m?.[2] === "/fire") {
      await new Promise<void>((r) => { release = r; });
      const made = firing({ key: `fir_${call.key}`, by: "manual", run_id: "01a1a88f-5f5c-7ce4-a912-fb765b62e88b" });
      firings[m[1]] = [made, ...(firings[m[1]] ?? [])];
      return json(202, made);
    }
    return json(404, { error: { code: "not_found", message: call.path, retryable: false } });
  }) as typeof globalThis.fetch;
  return { v2: createClient({ fetch }), calls, release: () => release(), hold, releaseHeld: () => held.splice(0).forEach((r) => r()) };
}

let root: ReturnType<typeof createRoot> | undefined;
// The page's clock, fixed: whether a one time has passed is read against it, never the wall clock.
const NOW = Date.parse("2026-11-10T00:00:00Z");
// A one-time "at" is typed in the browser's own zone: the tests pin it.
beforeEach(() => { vi.stubEnv("TZ", "UTC"); });
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.unstubAllEnvs(); });

async function open(v2: ReturnType<typeof createClient>, view: ScheduleView, minEvery?: number, refreshMs?: number) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const went: string[] = [];
  const agentName = (id: string) => (id === "triage" ? "Triage" : id);
  // failuresToPause: the server's threshold for turning a trigger off (capabilities' features.triggers.failures_to_pause).
  act(() => root!.render(createElement(SchedulesPage, { v2, view, go: (h: string) => void went.push(h), agentName, minEvery, failuresToPause: 5, now: () => NOW, ...(refreshMs ? { refreshMs } : {}) })));
  const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  await settle();
  const button = (label: RegExp) => [...host.querySelectorAll("button")].find((b) => label.test((b.textContent ?? "").trim()));
  const click = async (label: RegExp) => { await act(async () => { button(label)!.click(); }); await settle(); };
  const field = (name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLTextAreaElement;
  // The agent, the every's unit and the zone are pickers (picked by their names); a cron line is typed as a custom line
  // (ScheduleWhen); every other field is typed into.
  const PICKERS: Record<string, string> = { agent: "Agent", everyUnit: "Unit", timezone: "Time zone" };
  const set = async (name: string, value: string) => {
    if (PICKERS[name]) return pick(picker(host, PICKERS[name])!, value);
    if (name === "cron" && !field("cron")) await pick(picker(host, "Runs")!, "custom");
    await type(field(name), value);
  };
  const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => { Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const choose = async (kind: string) => { await act(async () => { (host.querySelector(`input[name="kind"][value="${kind}"]`) as HTMLInputElement).click(); }); };
  const issue = (field: string) => host.querySelector(`[data-issue="${field}"]`)?.textContent ?? null;
  return { host, went, button, click, set, type, choose, issue, settle, text: () => host.textContent ?? "" };
}

describe("the schedules list", () => {
  it("says a restored agent's trigger was turned off when its agent was archived", async () => {
    const disabled = { at: NIGHTLY.updated_at, reason: "agent_archived", detail: "The agent Triage is archived: unarchive it, then turn the trigger on." } as const;
    const t = await open(server({ triggers: [{ ...NIGHTLY, enabled: false, next_at: null, disabled }] }).v2, {});
    expect(t.text()).toContain("Turned off when its agent was archived.");
    expect(t.text()).not.toContain("is archived");
  });
  it("shows the temperature crossing without offering edit or a manual firing", async () => {
    const source = { kind: "device", event: "sensor.reading", computer: "cmp-abcdefghijkmnpqr", metric: "temperature", unit: "F", above: 85 } as const;
    const t = await open(server({ triggers: [{ ...NIGHTLY, source, next_at: null, last_firing: null }] }).v2, { trigger: NIGHTLY.id });
    expect(t.text()).toContain("Temperature crosses above 85 °F");
    expect(t.text()).toContain(source.computer);
    expect(t.text()).not.toContain("Run now");
    expect(t.text()).not.toContain("Edit");
  });
  it("shows the paired board on the double clap detail without offering a manual firing", async () => {
    const source = { kind: "device", event: "board.double_clap", computer: "cmp-abcdefghijkmnpqr" } as const;
    const t = await open(server({ triggers: [{ ...NIGHTLY, source, next_at: null, last_firing: null }] }).v2, { trigger: NIGHTLY.id });
    expect(t.text()).toContain(source.computer);
    expect(t.text()).not.toContain("Run now");
    expect(t.text()).not.toContain("Edit");
  });
  it("identifies a double clap on the paired device without describing a signed request", async () => {
    const source = { kind: "device", event: "board.double_clap", computer: "cmp-abcdefghijkmnpqr" } as const;
    const t = await open(server({ triggers: [{ ...NIGHTLY, source, next_at: null, last_firing: null }] }).v2, {});
    expect(t.text()).toContain("Device");
    expect(t.text()).toContain("Double clap on " + source.computer);
    expect(t.text()).not.toContain("signed request");
  });
  it("keeps the bar with its New buttons in view: the triggers scroll in the one box under it", async () => {
    const t = await open(server({ triggers: [NIGHTLY] }).v2, {});
    expect(expectPinnedBar(t.host).querySelector('[data-trigger="trg_1"]')).not.toBeNull();
    expect(t.host.querySelector("header")!.textContent).toContain("New schedule");
  });
  it("names each schedule, its agent, when it fires, its next time, whether it is paused, and how its last firing went", async () => {
    const paused: Trigger = { ...NIGHTLY, id: "trg_2", name: "every five", enabled: false, next_at: null, source: { kind: "schedule", every_s: 300, start_at: "2026-11-04T00:00:00Z" }, last_firing: null };
    const t = await open(server({ triggers: [NIGHTLY, paused] }).v2, {});
    const rows = [...t.host.querySelectorAll("[data-trigger]")];
    expect(rows.map((r) => r.getAttribute("data-trigger"))).toEqual(["trg_1", "trg_2"]);
    expect(rows[0].textContent).toContain("nightly triage");
    expect(rows[0].textContent).toContain("Triage");
    expect(rows[0].textContent).toContain("At 9:30 AM your time (01:30 America/Los_Angeles) · next Thu Nov 5, 9:30 AM UTC · Triage");
    expect(rows[0].textContent).toContain("Skipped: The last run is still working.");
    expect(rows[0].querySelector('a[href="#/triggers/trg_1"]')).not.toBeNull();
    expect(rows[1].textContent).toContain("Every 5 minutes · no next time");
    expect(rows[1].textContent).toContain("Paused");
    expect(rows[1].textContent).toContain("Not fired yet");
    await t.click(/^New schedule$/);
    expect(t.went).toEqual(["#/triggers/new"]);
  });
  // A schedule fires while its page is open: the page reads again on its own, so a new firing shows with no reload.
  it("says a schedule that turned itself off, and why, apart from one a person paused", async () => {
    const off: Trigger = { ...NIGHTLY, enabled: false, next_at: null, failures_in_a_row: 5, disabled: { at: "2026-11-05T09:00:00Z", reason: "auto_paused" } };
    const t = await open(server({ triggers: [off] }).v2, {});
    const row = t.host.querySelector("[data-trigger]")!;
    expect(row.textContent).toContain("Turned off");
    expect(row.textContent).toContain("Turned off after 5 failures in a row.");
    expect(row.textContent).not.toContain("Paused");
  });
  it("reads the schedules again while it is open", async () => {
    const triggers = [NIGHTLY];
    const t = await open(server({ triggers }).v2, {}, undefined, 30);
    expect(t.host.querySelectorAll("[data-trigger]")).toHaveLength(1);
    triggers.push({ ...NIGHTLY, id: "trg_2", name: "every five" });
    for (let i = 0; i < 20 && t.host.querySelectorAll("[data-trigger]").length < 2; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(t.host.querySelectorAll("[data-trigger]")).toHaveLength(2);
  });
  // GET /triggers lists every kind: schedules and webhooks each show as a row with its kind, and a schedule that sends a
  // message to a run shows too, its target said, never a broken row.
  it("shows every trigger: schedules, webhooks and messages to a run", async () => {
    const hook = { ...NIGHTLY, id: "trg_hook", name: "on push", source: { kind: "webhook" } } as unknown as Trigger;
    const message = { ...NIGHTLY, id: "trg_msg", name: "nudge", target: { kind: "message_run", run_id: "r1", input: { content: "Go on." } } } as unknown as Trigger;
    const t = await open(server({ triggers: [NIGHTLY, hook, message] }).v2, {});
    expect([...t.host.querySelectorAll("[data-trigger]")].map((r) => r.getAttribute("data-trigger"))).toEqual(["trg_1", "trg_hook", "trg_msg"]);
    expect([...t.host.querySelectorAll("[data-trigger] a")].map((a) => a.getAttribute("href"))).toEqual(["#/triggers/trg_1", "#/triggers/trg_hook", "#/runs/r1"]);
    expect(t.text()).not.toContain("not shown here");
    expect(t.text()).not.toContain("undefined");
  });
  it("gives no time for a run's own wake that its interrupted run holds back", async () => {
    const wake = { ...NIGHTLY, id: "trg_wake", name: "wake", source: { kind: "schedule", at: NIGHTLY.next_at }, target: { kind: "message_run", run_id: "r1", input: {}, wake: { by: "run", reason: "Look again." } } };
    const t = await open(server({ triggers: [{ ...wake, wake_held: true } as unknown as Trigger] }).v2, {});
    const row = t.host.querySelector("[data-trigger]")!.textContent!;
    expect(row).toContain("Held: its run was interrupted. It wakes nothing until somebody writes to the run.");
    expect(row).not.toMatch(/Once,|next /);
  });
  // A row whose agent has tools that ask says so, as the trigger's own page does (UnattendedWarning's title), naming those
  // tools, on every kind of trigger. The page reads each agent once, however many rows start it.
  it("says on each row of every kind whose agent has tools that ask that it waits for your approval, naming them, reading each agent once", async () => {
    const on = (id: string, source: unknown, agent = "mailer") => ({ ...NIGHTLY, id, name: id, next_at: null, last_firing: null, source, target: { ...NIGHTLY.target, agent_id: agent } }) as unknown as Trigger;
    const kinds = [
      on("t_schedule", { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" }),
      on("t_webhook", { kind: "webhook" }),
      on("t_github", { kind: "github", accept: [{ event: "pull_request", actions: ["opened"] }] }),
      on("t_app", { kind: "composio", server: "gh", event: "GITHUB_ISSUE_ADDED_EVENT", config: { owner: "acme", repo: "web" } }),
      on("t_feed", { kind: "feed", urls: ["https://status.example.test/feed"], every_s: 900 }),
      on("t_email", { kind: "email", account: "default", mailbox: "INBOX", every_s: 60 }),
    ];
    const quiet = on("t_quiet", { kind: "webhook" }, "triage");
    const triggers = [...kinds];
    const s = server({ triggers });
    // Each agent read whose answer has come back: the page's own handler of it runs right after.
    const answered: string[] = [];
    const read = s.v2.getAgent;
    s.v2.getAgent = (...args: Parameters<typeof read>) => read(...args).then((r) => { answered.push(args[0]); return r; });
    const t = await open(s.v2, {}, undefined, 30);
    const row = (id: string) => t.host.querySelector(`[data-trigger="${id}"]`)!;
    // A later read of the list names an agent the first did not: that one is read then, and the others not again.
    triggers.push(quiet);
    const triageRead = () => s.calls.some((c) => c.path === "/v2/agents/triage") && answered.includes("triage");
    for (let i = 0; i < 50 && !(row("t_quiet") && triageRead()); i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    // The page's handler of the triage answer, queued behind the one above, has run.
    await act(async () => {});
    for (const k of kinds) {
      const cue = row(k.id).querySelector("[data-asks]");
      expect(cue?.textContent, k.id).toBe("Waits for your approval: send_email and create_issue_comment");
    }
    expect(row("t_quiet").querySelector("[data-asks]")).toBeNull();
    expect(row("t_quiet").textContent).not.toContain("Waits for your approval");
    expect(s.calls.filter((c) => c.path === "/v2/agents/mailer").length).toBe(1);
    expect(s.calls.filter((c) => c.path === "/v2/agents/triage").length).toBe(1);
  });
  // The page is framed as every list page is (Agents, Runs): a header bar with the place's icon and its name in
  // caps, and the actions in that bar, the one main action last.
  it("has the list pages' header bar: the navigation's icon, the name in caps, and the actions, under the name where the bar is narrow", async () => {
    const t = await open(server({ triggers: [NIGHTLY] }).v2, {});
    const header = t.host.querySelector("header")!;
    const h1 = header.querySelector("h1")!;
    expect(h1.textContent).toBe("Triggers");
    expect(h1.className.split(" ")).toContain("caps");
    expect(h1.querySelector("svg")?.getAttribute("class")).toContain("lucide-calendar-clock");
    for (const c of ["min-h-12", "border-b"]) expect(header.className.split(" ")).toContain(c);
    // The six at every width, in columns where they wrap (the triggers-bar browser flow measures them).
    const row = header.querySelector("[data-new-triggers]")!;
    const actions = [...row.querySelectorAll("button")];
    expect(actions.map((b) => b.textContent?.trim())).toEqual(["New app trigger", "New GitHub trigger", "New webhook", "New feed trigger", "New email trigger", "New schedule"]);
    // Toolbar-sized, and one main action, the last.
    for (const b of actions) expect(b.className.split(" "), b.textContent ?? "").toContain("h-control-sm");
    expect(actions.map((b) => /\bbg-primary\/10\b/.test(b.className))).toEqual([false, false, false, false, false, true]);
    // The layout is by the bar's own width (the triggers-bar browser flow measures it). Narrow, the buttons are under
    // the bar's name, as wide as the bar, so they start at its left edge: two columns, three, then one row of six.
    // Only from 72rem do they share the name's line.
    expect(header.className.split(" ")).toContain("@container");
    for (const c of NEW_ROWS.split(" ")) expect(row.className.split(" "), c).toContain(c);
    for (const c of ["grid", "w-full", "grid-cols-2", "@[38rem]:grid-cols-3", "@[65rem]:flex", "@[65rem]:[&>button]:grow", "@[72rem]:w-auto", "@[72rem]:[&>button]:grow-0"]) expect(row.className.split(" "), c).toContain(c);
    // Nothing pushes them to the right, and no breakpoint shows them: one that did (sm:) would be written after the
    // bar's widths and undo the one line.
    expect(row.className).not.toMatch(/(^| )(ml-auto|justify-end)( |$)/);
    expect(row.className).not.toMatch(/(^| )sm:(grid|flex|block)( |$)/);
    // The name's line: whole pixels; beside the sidebar as high as the sidebar's logo row leaves it, with the bar's
    // rows 6px apart, so the name is level with the logo and the buttons start under the logo row's edge.
    for (const c of NAME_LINE.split(" ")) expect(h1.className.split(" "), c).toContain(c);
    for (const c of ["leading-5", "roomy:min-h-9", "@[72rem]:!min-h-5"]) expect(h1.className.split(" "), c).toContain(c);
    for (const c of ["gap-3", "roomy:gap-y-1.5"]) expect(header.className.split(" "), c).toContain(c);
  });

  it("keeps the six on a phone, in the smallest button's measures, with no menu in their place", async () => {
    const t = await open(server({ triggers: [NIGHTLY] }).v2, {});
    const header = t.host.querySelector("header")!;
    const row = header.querySelector("[data-new-triggers]")!;
    // Every button of the bar is one of the six: none stands in for them, and no width hides them.
    expect([...header.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(["New app trigger", "New GitHub trigger", "New webhook", "New feed trigger", "New email trigger", "New schedule"]);
    expect(row.className).not.toMatch(/hidden/);
    const phone = row.className.split(" ");
    for (const c of PHONE_NEW.split(" ")) expect(phone, c).toContain(c);
    // Under the bar's name, as wide as the bar.
    expect(phone).toContain("w-full");
    // What the xs button sets, a phone sets, so the two stay one size.
    const xs = buttonVariants({ size: "xs" }).split(" ");
    for (const c of ["gap-1.5", "px-2", "text-label"]) { expect(xs, c).toContain(c); expect(phone, c).toContain(`max-sm:[&>button]:${c}`); }
    // xs is 28px high (h-7). A phone's is at least that: a long name takes a second line there and is never cut.
    expect(xs).toContain("h-7");
    for (const c of ["h-auto", "min-h-7", "whitespace-normal", "text-left"]) expect(phone, c).toContain(`max-sm:[&>button]:${c}`);
    // Whole pixels, so a name and its icon share the button's middle: a 16px line for the name, and a 20px line for
    // the bar's own name above the buttons (the triggers-bar browser flow measures both).
    expect(phone).toContain("max-sm:[&>button]:leading-4");
    expect(header.querySelector("h1")!.className.split(" ")).toContain("leading-5");
    // A press opens the kind's form, as at any width.
    await t.click(/^New GitHub trigger$/);
    expect(t.went).toEqual(["#/triggers/new-github"]);
  });

  it("offers each kind as a peer, unframed, when there is none: no main action among them", async () => {
    const t = await open(server({ triggers: [] }).v2, {});
    const panel = t.host.querySelector('section[aria-labelledby="first-trigger"]')!;
    // No frame around the panel: its cards are its only boxes, and it starts at the page's own left edge.
    expect(panel.className).not.toMatch(/primary|border|\bp-\d/);
    expect(panel.parentElement!.className.split(" ")).toContain("px-5");
    for (const b of panel.querySelectorAll("li button")) expect(b.className, b.textContent ?? "").not.toMatch(/bg-primary/);
    expect(t.host.querySelector("header h1")?.textContent).toBe("Triggers");
  });

  it("says there are none yet, with the way to make one", async () => {
    const t = await open(server({ triggers: [] }).v2, {});
    expect(t.text()).toContain("No triggers yet");
    expect(t.button(/^New schedule$/)).toBeTruthy();
    // The six things that can start a run, each with its own way in.
    const panel = t.host.querySelector('section[aria-labelledby="first-trigger"]')!;
    expect(panel.querySelector("h2")?.textContent).toBe("Start runs without being here");
    expect([...panel.querySelectorAll("li button")].map((b) => b.textContent)).toEqual(["New schedule", "New webhook", "New GitHub trigger", "New app trigger", "New feed trigger", "New email trigger"]);
    expect(panel.textContent).toContain("At the times you set: every day or week at a time, every few minutes or hours, or once.");
    expect(panel.textContent).toContain("Save the account in Settings → Email first.");
    expect(panel.textContent).not.toMatch(/cron/i);
    // Each is on the page once: the header's six show when there is a trigger.
    for (const name of ["New schedule", "New webhook", "New GitHub trigger", "New app trigger", "New feed trigger", "New email trigger"]) expect([...t.host.querySelectorAll("button")].filter((b) => b.textContent?.trim() === name).length, name).toBe(1);
  });
});

describe("a new schedule", () => {
  it("every field's label names its one control, so a click on the label goes to it", async () => {
    const t = await open(server().v2, { trigger: null });
    const named = Object.fromEntries([...t.host.querySelectorAll("label")].filter((l) => l.control).map((l) => [l.textContent, (l.control as HTMLInputElement).name || l.control!.getAttribute("aria-label")]));
    // The agent's control is the picker's field (a button; its value goes in a hidden input named "agent").
    // So are the schedule's shape and its zone (ScheduleWhen's and ZonePicker's fields).
    // A label's text carries the * its field's save needs (Field's required).
    expect(named).toMatchObject({ Name: "name", Runs: "Runs", "Time zone": "Time zone", "Agent *": "Agent", "Each run is asked *": "content" });
  });
  it("says the schedule and its zone in plain words, with no cron or zone-database terms", async () => {
    const t = await open(server().v2, { trigger: null });
    expect(t.text()).toContain("The time zone this schedule runs in.");
    // The custom line's own field too, once picked.
    await pick(picker(t.host, "Runs")!, "custom");
    expect(t.host.querySelector('input[aria-label="Custom schedule"]')).toBeTruthy();
    expect(t.text()).not.toMatch(/cron line|IANA|cron expression|crontab/i);
  });
  it("the Every form's amount and unit are two controls with two ids; the label names the amount", async () => {
    const t = await open(server().v2, { trigger: null });
    await t.choose("every");
    const ids = [...t.host.querySelectorAll("[id]")].map((e) => e.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    // "Every" is also the kind's own choice above; the field's label is the one whose control is the amount.
    const every = [...t.host.querySelectorAll("label")].find((l) => l.textContent === "Every" && (l.control as HTMLInputElement | null)?.name === "every")!;
    expect(every).toBeTruthy();
    const unit = t.host.querySelector('button[aria-label="Unit"]')!;
    expect(unit.id).toBe("schedule-every-unit");
    expect(unit.id).not.toBe(every.control!.id);
  });
  it("sends the schedule picked in words as its cron line in its zone, the agent, the input and the cap, then opens it", async () => {
    const { v2, calls } = server();
    const t = await open(v2, { trigger: null });
    await t.set("name", "nightly triage");
    // No cron line to type: every day, at 01:30.
    await pick(picker(t.host, "Runs")!, "daily");
    await t.type(t.host.querySelector<HTMLInputElement>('[data-schedule-when] input[type="time"]')!, "01:30");
    await t.set("timezone", "America/Los_Angeles");
    await t.set("agent", "triage");
    await t.set("content", "Triage last night's issues.");
    await t.set("maxCost", "2");
    await t.click(/^Create schedule$/);
    expect(calls.filter((c) => c.method === "POST")).toEqual([{ method: "POST", path: "/v2/triggers", key: expect.stringMatching(/.+/), body: {
      name: "nightly triage", enabled: true, source: { kind: "schedule", cron: "30 1 * * *", timezone: "America/Los_Angeles" },
      target: { kind: "start_run", agent_id: "triage", input: { content: "Triage last night's issues." }, max_cost_usd: 2 },
    } }]);
    expect(t.went).toEqual(["#/triggers/trg_new"]);
  });
  it("sends every N minutes, or one time, as the kind picked", async () => {
    const { v2, calls } = server();
    const t = await open(v2, { trigger: null });
    await t.choose("every");
    await t.set("every", "5");
    await t.set("agent", "triage");
    await t.set("content", "Look.");
    await t.set("maxCost", "0.5");
    await t.click(/^Create schedule$/);
    expect((calls.find((c) => c.method === "POST")!.body as { source: unknown }).source).toEqual({ kind: "schedule", every_s: 300 });
  });
  it("takes one time in the browser's own zone, says the instant it becomes, and asks no zone for it", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const { v2, calls } = server();
    const t = await open(v2, { trigger: null });
    await t.choose("at");
    expect(t.host.querySelector('[name="timezone"]')).toBeNull();
    await t.set("at", "2026-11-05T01:30");
    expect(t.text()).toContain("= Nov 5, 9:30 AM UTC");
    await t.set("agent", "triage");
    await t.set("content", "Look.");
    await t.set("maxCost", "1");
    await t.click(/^Create schedule$/);
    expect((calls.find((c) => c.method === "POST")!.body as { source: unknown }).source).toEqual({ kind: "schedule", at: "2026-11-05T09:30:00Z" });
  });
  it("says the shortest interval the server takes, from what it serves", async () => {
    const t = await open(server().v2, { trigger: null }, 120);
    await t.choose("every");
    expect(t.text()).toContain("At least 2 minutes.");
  });
  // The server takes no cap when the agent has a default (each firing uses the agent's): the field is optional then.
  it("leaves the cap out on an agent with a default cap, and says the default under the field", async () => {
    const { v2, calls } = server();
    const t = await open(v2, { trigger: null });
    await t.set("cron", "* * * * *");
    await t.set("agent", "story");
    await t.set("content", "Say hello.");
    expect(t.text()).toContain("Uses the agent's default ($0.50) if empty.");
    await t.click(/^Create schedule$/);
    expect(t.issue("target.max_cost_usd")).toBeNull();
    const posted = calls.find((c) => c.method === "POST")?.body as { target: Record<string, unknown> } | undefined;
    expect(posted?.target).toEqual({ kind: "start_run", agent_id: "story", input: { content: "Say hello." } });
  });
  it("says the server's refusal of the cap under the cap", async () => {
    const message = "max_cost_usd must be a number above 0.";
    const { v2 } = server({ write: () => refuse([{ field: "target.max_cost_usd", reason: "invalid", message }]) });
    const t = await open(v2, { trigger: null });
    await t.set("cron", "* * * * *");
    await t.set("agent", "story");
    await t.set("content", "Say hello.");
    await t.click(/^Create schedule$/);
    expect(t.issue("target.max_cost_usd")).toBe(message);
  });
  it("needs no cap: with the field empty and no agent default, the schedule is sent with none", async () => {
    const { v2, calls } = server();
    const t = await open(v2, { trigger: null });
    await t.set("cron", "30 1 * * *");
    await t.set("agent", "triage");
    await t.set("content", "Triage.");
    await t.click(/^Create schedule$/);
    expect(t.issue("target.max_cost_usd")).toBeNull();
    const [made] = calls.filter((c) => c.method === "POST");
    expect(made, JSON.stringify(calls)).toBeDefined();
    expect((made!.body as { target: Record<string, unknown> }).target.max_cost_usd).toBeUndefined();
  });
  it("says a one time already passed in words on the time field, and clears it once a time ahead is picked (#2248)", async () => {
    const message = "Pick a time in the future: 2026-11-09T09:30:00Z has already passed.";
    const { v2 } = server({ write: () => refuse([{ field: "source.at", reason: "invalid", message }]) });
    const t = await open(v2, { trigger: null });
    await t.choose("at");
    await t.set("at", "2026-11-09T09:30");
    await t.set("agent", "triage");
    await t.set("content", "Look.");
    await t.set("maxCost", "1");
    await t.click(/^Create schedule$/);
    // In the person's own time (UTC here), as the schedule line reads: never the API's ISO time.
    expect(t.issue("source.at")).toBe("Pick a time in the future: Nov 9, 9:30 AM UTC has already passed.");
    expect(t.text()).not.toContain("2026-11-09T09:30:00Z");
    expect(t.text()).not.toContain("at is in the past");
    // Still past (the page's clock is 2026-11-10T00:00Z): the issue stays, naming the time now picked.
    await t.set("at", "2026-11-09T23:59");
    expect(t.issue("source.at")).toBe("Pick a time in the future: Nov 9, 11:59 PM UTC has already passed.");
    await t.set("at", "2026-11-12T09:30");
    expect(t.issue("source.at")).toBeNull();
    expect(t.went).toEqual([]);
  });

  // QA: a 9:00 AM picked in New York on a day whose 9:00 AM has passed read "Pick a time in the future:
  // 2026-11-11T14:00:00Z has already passed." It reads the time picked, in the person's zone: "9:00 AM today".
  it("a one time already passed today reads the time picked, in the person's own time, as today: no ISO", async () => {
    vi.stubEnv("TZ", "America/New_York");
    // The page's clock, 2026-11-10T00:00Z, is 7:00 PM on Nov 9 in New York; 9:00 AM that day is 14:00Z.
    const message = "Pick a time in the future: 2026-11-09T14:00:00Z has already passed.";
    const { v2 } = server({ write: () => refuse([{ field: "source.at", reason: "invalid", message }]) });
    const t = await open(v2, { trigger: null });
    await t.choose("at");
    await t.set("at", "2026-11-09T09:00");
    await t.set("agent", "triage");
    await t.set("content", "Look.");
    await t.set("maxCost", "1");
    await t.click(/^Create schedule$/);
    expect(t.issue("source.at")).toBe("Pick a time in the future: 9:00 AM today has already passed.");
    expect(t.text()).not.toContain("2026-11-09T14:00:00Z");
  });

  // A browser clock behind the server's: a time a minute ahead of the page's clock (2026-11-10T00:00Z) has already passed
  // on the server's. Its refusal is read as the past-time one, so the sentence is the person's time, never the ISO.
  it("a time ahead of the page's clock that the server refuses as passed reads in the person's time: no ISO", async () => {
    const message = "Pick a time in the future: 2026-11-10T00:01:00Z has already passed.";
    const { v2 } = server({ write: () => refuse([{ field: "source.at", reason: "invalid", message }]) });
    const t = await open(v2, { trigger: null });
    await t.choose("at");
    await t.set("at", "2026-11-10T00:01");
    await t.set("agent", "triage");
    await t.set("content", "Look.");
    await t.set("maxCost", "1");
    await t.click(/^Create schedule$/);
    expect(t.issue("source.at")).toBe("Pick a time in the future: 12:01 AM today has already passed.");
    expect(t.text()).not.toContain("2026-11-10T00:01:00Z");
  });

  it("a refusal of a time ahead for any other reason keeps the server's words", async () => {
    const message = "at is too far ahead";
    const { v2 } = server({ write: () => refuse([{ field: "source.at", reason: "invalid", message }]) });
    const t = await open(v2, { trigger: null });
    await t.choose("at");
    await t.set("at", "2026-11-12T09:30");
    await t.set("agent", "triage");
    await t.set("content", "Look.");
    await t.set("maxCost", "1");
    await t.click(/^Create schedule$/);
    expect(t.issue("source.at")).toBe(message);
  });

  it("shows each issue of the server's 422 under the field it names: an agent with no revision under the agent", async () => {
    const message = "the agent flow has no current revision";
    const { v2 } = server({ write: () => refuse([{ field: "target.agent_id", reason: "invalid", message }, { field: "source.cron", reason: "invalid", message: "cron is five fields" }]) });
    const t = await open(v2, { trigger: null });
    await t.set("cron", "30 1 * *");
    await t.set("agent", "flow");
    await t.set("content", "Refund.");
    await t.set("maxCost", "1");
    await t.click(/^Create schedule$/);
    expect(t.issue("target.agent_id")).toBe(message);
    expect(t.issue("source.cron")).toBe("cron is five fields");
    expect(t.went).toEqual([]);
  });
});

describe("one schedule", () => {
  const archiveMessage = "The agent Triage is archived: unarchive it, then turn the trigger on.";
  const archived = { at: NIGHTLY.updated_at, reason: "agent_archived", detail: archiveMessage } as const;
  it("allows Pause and disables Run now and Resume while the first agent read is pending", async () => {
    const s = server({ triggers: [{ ...NIGHTLY }] });
    vi.spyOn(s.v2, "getAgent").mockImplementation(() => new Promise(() => {}));
    const t = await open(s.v2, { trigger: NIGHTLY.id });
    expect(t.button(/^Pause$/)?.disabled).toBe(false);
    await t.click(/^Pause$/);
    expect(t.button(/^Resume$/)?.disabled).toBe(true);
    expect(t.button(/^Run now$/)?.disabled).toBe(true);
  });

  it("allows Resume and Run now when the first agent read fails", async () => {
    const triggers = [{ ...NIGHTLY, enabled: false, next_at: null }];
    const t = await open(server({ agents: [], triggers }).v2, { trigger: NIGHTLY.id });
    expect(t.button(/^Resume$/)?.disabled).toBe(false);
    expect(t.button(/^Run now$/)?.disabled).toBe(false);
  });

  const paused = { ...NIGHTLY, target: { kind: "start_run", agent_id: "triage", input: {} }, enabled: false, next_at: null } as const;
  const capped = { ...AGENTS[0], definition: { name: "Triage", max_cost_usd: 2 } };
  const refresh = async () => { await act(async () => { document.dispatchEvent(new Event("visibilitychange")); }); };

  async function slowAgent() {
    const s = server({ agents: [capped], triggers: [paused] });
    const getAgent = s.v2.getAgent;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const reads = vi.spyOn(s.v2, "getAgent").mockImplementation(async (id) => { await held; return getAgent(id); });
    const t = await open(s.v2, { trigger: NIGHTLY.id });
    return { t, reads, release: async () => { await act(async () => { release(); }); await t.settle(); } };
  }

  it("accepts a slow agent read while two trigger refreshes await their agent answers", async () => {
    const { t, reads, release } = await slowAgent();
    reads.mockClear().mockImplementation(() => new Promise(() => {}));
    await refresh();
    await refresh();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(t.button(/^Resume$/)?.disabled).toBe(true);
    await release();
    expect(t.button(/^Resume$/)?.disabled).toBe(false);
    expect(t.button(/^Run now$/)?.disabled).toBe(false);
    expect(t.text()).toContain("Agent's default ($2.00)");
  });

  it("keeps a newer archive answer when the earlier active agent read finishes last", async () => {
    const { t, reads, release } = await slowAgent();
    reads.mockImplementation(server({ agents: [{ ...capped, archived_at: archived.at }] }).v2.getAgent);
    await refresh();
    expect(t.text()).toContain(archiveMessage);
    await release();
    expect(t.text()).toContain(archiveMessage);
    expect(t.button(/^Resume$/)).toBeUndefined();
    expect(t.button(/^Run now$/)).toBeUndefined();
  });

  it("accepts an earlier successful agent read after a newer failure", async () => {
    const { t, reads, release } = await slowAgent();
    reads.mockRejectedValue(new Error("Agent unavailable"));
    await refresh();
    expect(t.button(/^Resume$/)?.disabled).toBe(false);
    await release();
    expect(t.text()).toContain("Agent's default ($2.00)");
  });

  it("keeps the archive notice and default cap on a failed refresh", async () => {
    const agents = [{ ...capped, archived_at: archived.at }];
    const t = await open(server({ agents, triggers: [paused] }).v2, { trigger: NIGHTLY.id });
    expect(t.text()).toContain(archiveMessage);
    expect(t.text()).toContain("Agent's default ($2.00)");

    agents.pop();
    await refresh();
    await t.settle();
    expect(t.text()).toContain("Agent's default ($2.00)");
    expect(t.text()).toContain(archiveMessage);
    expect(t.button(/^Resume$/)).toBeUndefined();
    expect(t.button(/^Run now$/)).toBeUndefined();
  });

  it("keeps the connected agent's no-cap explanation on a failed refresh", async () => {
    const agents = [{ ...AGENTS[0], definition: { name: "Triage", native: { connected: true } } }];
    const t = await open(server({ agents, triggers: [paused] }).v2, { trigger: NIGHTLY.id });
    const noCap = () => t.host.querySelector("[data-no-cap]")?.textContent;
    const explanation = noCap();
    expect(explanation).toContain("AgentRun cannot cap its runs");
    agents.pop();
    await refresh();
    await t.settle();
    expect(noCap()).toBe(explanation);
  });

  it.each([
    ["turned off with its agent", archived],
    ["paused without a reason", null],
  ] as const)("explains the archive once and hides Resume and Run now for a trigger %s", async (_, disabled) => {
    const agents = [{ ...AGENTS[0], archived_at: archived.at }];
    const triggers = [{ ...NIGHTLY, enabled: false, next_at: null, disabled }];
    const t = await open(server({ agents, triggers }).v2, { trigger: NIGHTLY.id });
    expect(t.button(/^Resume$/)).toBeUndefined();
    expect(t.button(/^Run now$/)).toBeUndefined();
    expect(t.host.querySelector("[data-disabled]")?.textContent).toContain(archiveMessage);
    expect(t.text().split(archiveMessage)).toHaveLength(2);
    expect(t.button(/^Edit$/)).toBeDefined();
    expect(t.button(/^Delete$/)).toBeDefined();
  });

  it("offers Resume and Run now for a restored agent with an archive reason on the trigger", async () => {
    const triggers = [{ ...NIGHTLY, enabled: false, next_at: null, disabled: archived }];
    const t = await open(server({ triggers }).v2, { trigger: NIGHTLY.id });
    expect(t.button(/^Resume$/)).toBeDefined();
    expect(t.button(/^Run now$/)).toBeDefined();
  });

  const offWithAgent = "Turned off when its agent was archived.";
  const off = { ...NIGHTLY, enabled: false, next_at: null, disabled: archived } as const;
  const notice = (host: Element) => host.querySelector("[data-disabled]")?.textContent?.trim();

  it("says a restored agent's trigger was turned off with the archive and that Resume turns it on", async () => {
    const t = await open(server({ triggers: [off] }).v2, { trigger: NIGHTLY.id });
    expect(notice(t.host)).toBe(`${offWithAgent} Resume turns it on again.`);
    expect(t.text()).not.toContain("is archived");
  });

  it("does not say Resume turns on a restored agent's one-time schedule whose time has passed", async () => {
    const source = { kind: "schedule", at: "2026-11-04T09:30:00Z", timezone: "UTC" } as const;
    const t = await open(server({ triggers: [{ ...off, source, last_firing: null }] }).v2, { trigger: NIGHTLY.id });
    expect(notice(t.host)).toBe(offWithAgent);
  });

  it("says only that the archive turned the trigger off while the agent is not read", async () => {
    const s = server({ triggers: [off] });
    vi.spyOn(s.v2, "getAgent").mockImplementation(() => new Promise(() => {}));
    const t = await open(s.v2, { trigger: NIGHTLY.id });
    expect(notice(t.host)).toBe(offWithAgent);
  });

  it("says only that the archive turned the trigger off when the agent read fails", async () => {
    const t = await open(server({ agents: [], triggers: [off] }).v2, { trigger: NIGHTLY.id });
    expect(notice(t.host)).toBe(offWithAgent);
  });

  it("lists its firings, newest first: what came of each, its time, by hand or not, and its run", async () => {
    const firings = { trg_1: [
      firing({ key: "f3", status: "started", by: "manual", run_id: "01a1a88f-5f5c-7ce4-a912-fb765b62e88b" }),
      firing({ key: "f2", status: "missed", count: 3, reason: "The server was down or its timer late." }),
      firing({ key: "f1", status: "failed", error: { code: "agent_not_runnable", message: "No model." } }),
    ] };
    const t = await open(server({ firings }).v2, { trigger: "trg_1" });
    expect(t.text()).toContain("nightly triage");
    expect(t.text()).toContain("At 9:30 AM your time (01:30 America/Los_Angeles) · next Thu Nov 5, 9:30 AM UTC");
    expect(t.text()).toContain("$2.00 a run");
    const rows = [...t.host.querySelectorAll("[data-firing]")];
    expect(rows.map((r) => r.getAttribute("data-firing"))).toEqual(["f3", "f2", "f1"]);
    expect(rows[0].textContent).toContain("Started");
    expect(rows[0].textContent).toContain("Run now");
    expect(rows[0].querySelector('a[href="#/runs/01a1a88f-5f5c-7ce4-a912-fb765b62e88b"]')?.textContent).toContain("62e88b");
    expect(rows[1].textContent).toContain("Missed 3 times: The server was down or its timer late.");
    expect(rows[2].textContent).toContain("Failed: No model.");
  });
  // The console says every time in the viewer's own zone; only a one time's input names UTC (the instant it sends).
  it("says its times in the viewer's own zone, with no UTC on them", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const firings = { trg_1: [firing({ key: "f1", status: "started", run_id: "r1" })] };
    const t = await open(server({ firings }).v2, { trigger: "trg_1" });
    // Its own zone is the viewer's: no parentheses, the zone said once, on its next time.
    expect(t.text()).toContain("At 1:30 AM your time · next Thu Nov 5, 1:30 AM PST");
    expect(t.text()).not.toContain("America/Los_Angeles");
    expect(t.host.querySelector("[data-firing]")?.textContent).toContain("Nov 4, 1:30 AM");
    expect(t.text()).not.toContain("UTC");
  });
  it("reads its firings again while it is open, so a timed firing and its run show with no reload", async () => {
    const firings: Record<string, Firing[]> = {};
    const t = await open(server({ firings }).v2, { trigger: "trg_1" }, undefined, 30);
    expect(t.host.querySelectorAll("[data-firing]")).toHaveLength(0);
    firings.trg_1 = [firing({ key: "f9", status: "started", run_id: "01a1a88f-5f5c-7ce4-a912-fb765b62e88b" })];
    for (let i = 0; i < 20 && !t.host.querySelector("[data-firing]"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(t.host.querySelector("[data-firing]")?.textContent).toContain("On schedule");
    expect(t.host.querySelector('[data-firing] a[href="#/runs/01a1a88f-5f5c-7ce4-a912-fb765b62e88b"]')).not.toBeNull();
  });
  // As SWR's refreshInterval with refreshWhenHidden off: a hidden tab reads nothing, and reads once when it shows again.
  it("reads nothing while the tab is hidden, and once when it shows again", async () => {
    let hidden = true;
    const visibility = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState")!;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
    try {
      const firings: Record<string, Firing[]> = {};
      const s = server({ firings });
      const t = await open(s.v2, { trigger: "trg_1" }, undefined, 30);
      const reads = () => s.calls.filter((c) => c.method === "GET" && c.path === "/v2/triggers/trg_1/firings").length;
      expect(reads()).toBe(1);
      firings.trg_1 = [firing({ key: "f9", status: "started", run_id: "r9" })];
      await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
      expect(reads()).toBe(1);
      expect(t.host.querySelector("[data-firing]")).toBeNull();
      hidden = false;
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await t.settle();
      expect(reads()).toBeGreaterThanOrEqual(2);
      expect(t.host.querySelector("[data-firing]")?.textContent).toContain("On schedule");
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
      Object.defineProperty(Document.prototype, "visibilityState", visibility);
    }
  });
  it("says a schedule with no cap of its own runs under the agent's default, never an undefined cap", async () => {
    const own: Trigger = { ...NIGHTLY, target: { kind: "start_run", agent_id: "story", input: { content: "Say hello." } } };
    const t = await open(server({ triggers: [own] }).v2, { trigger: "trg_1" });
    expect(t.text()).toContain("Agent's default ($0.50)");
    expect(t.text()).not.toContain("undefined");
  });
  it("says a trigger that messages a run is not one this page opens, with nothing to change it", async () => {
    const message = { ...NIGHTLY, id: "trg_msg", name: "nudge", target: { kind: "message_run", run_id: "r1", input: { content: "Go on." } } } as unknown as Trigger;
    const t = await open(server({ triggers: [message] }).v2, { trigger: "trg_msg" });
    expect(t.text()).toContain("This trigger sends its firings to a run: this page doesn't open it yet.");
    expect(t.button(/^Pause$|^Resume$|^Edit$|^Run now$|^Delete$/)).toBeUndefined();
    expect(t.text()).not.toContain("undefined");
  });
  it("says why it turned itself off, and Resume turns it on again by enabled alone", async () => {
    const off: Trigger = { ...NIGHTLY, enabled: false, next_at: null, failures_in_a_row: 5, disabled: { at: "2026-11-05T09:00:00Z", reason: "auto_paused" } };
    const { v2, calls } = server({ triggers: [off] });
    const t = await open(v2, { trigger: "trg_1" });
    expect(t.host.querySelector('[role="status"][data-disabled]')?.textContent).toBe("Turned off after 5 failures in a row. Resume turns it on again.");
    await t.click(/^Resume$/);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ enabled: true }]);
  });
  it("tells a one-time schedule whose time passed while it was off to edit its time before Resume", async () => {
    const off: Trigger = { ...NIGHTLY, source: { kind: "schedule", at: "2026-11-05T09:30:00Z" }, enabled: false, next_at: null, last_firing: null, failures_in_a_row: 5, disabled: { at: "2026-11-05T09:00:00Z", reason: "auto_paused" } };
    const t = await open(server({ triggers: [off] }).v2, { trigger: "trg_1" });
    const text = t.host.querySelector('[role="status"][data-disabled]')?.textContent ?? "";
    expect(text).toContain("edit its time first, then Resume");
    expect(text).not.toContain("Resume turns it on again");
  });
  it("shows a caught-up last firing in the list too", async () => {
    const late: Trigger = { ...NIGHTLY, last_firing: { ...NIGHTLY.last_firing!, status: "started", reason: null, catch_up: true } };
    const t = await open(server({ triggers: [late] }).v2, {});
    expect(t.host.querySelector("[data-trigger]")?.textContent).toContain("Started · caught up late");
  });
  it("says a source that can't be read", async () => {
    const off: Trigger = { ...NIGHTLY, enabled: false, next_at: null, disabled: { at: "2026-11-05T09:00:00Z", reason: "source_unreadable", detail: "unknown time zone Mars/Base" } };
    const t = await open(server({ triggers: [off] }).v2, { trigger: "trg_1" });
    expect(t.host.querySelector('[role="status"][data-disabled]')?.textContent).toBe("Turned off: its source can't be read (unknown time zone Mars/Base). Edit its when, then Resume.");
  });
  it("marks a firing that caught up a time missed while the server was down, whatever came of it", async () => {
    const firings = { trg_1: [
      firing({ key: "f4", status: "started", run_id: "r1", catch_up: true }),
      firing({ key: "f3", status: "skipped", reason: "The last run is still working.", catch_up: true }),
      firing({ key: "f2", status: "failed", error: { code: "agent_not_runnable", message: "No model." }, catch_up: true }),
      firing({ key: "f0", status: "started", run_id: "r0" }),
    ] };
    const t = await open(server({ firings }).v2, { trigger: "trg_1" });
    const rows = [...t.host.querySelectorAll("[data-firing]")].map((r) => r.textContent ?? "");
    expect(rows[0]).toContain("On schedule, caught up late");
    expect(rows[1]).toContain("Skipped: The last run is still working. · caught up late");
    expect(rows[2]).toContain("Failed: No model. · caught up late");
    expect(rows[3]).not.toContain("caught up");
  });
  it("pauses and resumes by enabled alone", async () => {
    const { v2, calls } = server();
    const t = await open(v2, { trigger: "trg_1" });
    await t.click(/^Pause$/);
    await t.click(/^Resume$/);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ enabled: false }, { enabled: true }]);
  });
  // A background read asked before an action, answered after it, says how things stood before: it is dropped.
  it("keeps a Pause when a read asked before it answers after it", async () => {
    const s = server();
    const t = await open(s.v2, { trigger: "trg_1" }, undefined, 30);
    const reads = () => s.calls.filter((c) => c.method === "GET" && c.path === "/v2/triggers/trg_1").length;
    const before = reads();
    s.hold.on = true;
    for (let i = 0; i < 20 && reads() === before; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(reads()).toBe(before + 1);
    s.hold.on = false;
    await t.click(/^Pause$/);
    expect(t.button(/^Resume$/)).toBeTruthy();
    // The stale read answers; reads after it are held, so no later read can put the page right by itself.
    await act(async () => { s.releaseHeld(); s.hold.on = true; });
    await t.settle();
    expect(t.button(/^Resume$/)).toBeTruthy();
    expect(t.host.querySelector("h1")?.textContent).toContain("Paused");
  });
  it("keeps Run now's firing when a read asked before it answers after it", async () => {
    const s = server();
    const t = await open(s.v2, { trigger: "trg_1" }, undefined, 30);
    const reads = () => s.calls.filter((c) => c.method === "GET" && c.path === "/v2/triggers/trg_1/firings").length;
    const before = reads();
    s.hold.on = true;
    for (let i = 0; i < 20 && reads() === before; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    s.hold.on = false;
    await act(async () => { t.button(/^Run now$/)!.click(); });
    await act(async () => s.release());
    await t.settle();
    expect(t.host.querySelector("[data-firing]")?.textContent).toContain("Run now");
    // The stale read answers; reads after it are held, so no later read can put the page right by itself.
    await act(async () => { s.releaseHeld(); s.hold.on = true; });
    await t.settle();
    expect(t.host.querySelector("[data-firing]")?.textContent).toContain("Run now");
    expect(t.host.querySelector('[data-firing] a[href^="#/runs/"]')).not.toBeNull();
  });
  it("runs now once per click: a second click while the first is out sends nothing, the next click a new key", async () => {
    const s = server();
    const t = await open(s.v2, { trigger: "trg_1" });
    await act(async () => { t.button(/^Run now$/)!.click(); t.button(/^Run now|^Starting/)!.click(); });
    await t.settle();
    const fires = () => s.calls.filter((c) => c.method === "POST" && c.path.endsWith("/fire"));
    expect(fires()).toHaveLength(1);
    expect(fires()[0].key).toMatch(/^[0-9a-f-]{36}$/);
    await act(async () => s.release());
    await t.settle();
    expect(t.host.querySelector("[data-firing]")?.textContent).toContain("Started");
    await act(async () => { t.button(/^Run now$/)!.click(); });
    await t.settle();
    expect(fires()).toHaveLength(2);
    expect(fires()[1].key).not.toBe(fires()[0].key);
    await act(async () => s.release());
  });
  it("deletes after a confirm, and goes back to the list", async () => {
    const { v2, calls } = server();
    const t = await open(v2, { trigger: "trg_1" });
    await t.click(/^Delete$/);
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    await t.click(/^Yes, delete$/);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/v2/triggers/trg_1"]);
    expect(t.went).toEqual(["#/triggers"]);
  });
});

describe("editing a schedule", () => {
  // A schedule with no cap of its own (the agent's default applies) edits like any other: its cap stays left out.
  it("saves a name alone on a schedule with no cap of its own", async () => {
    const own: Trigger = { ...NIGHTLY, target: { kind: "start_run", agent_id: "story", input: { content: "Say hello." } } };
    const { v2, calls } = server({ triggers: [own] });
    const t = await open(v2, { trigger: "trg_1", edit: true });
    expect((t.host.querySelector('[name="maxCost"]') as HTMLInputElement).value).toBe("");
    await t.set("name", "nightly");
    await t.click(/^Save changes$/);
    expect(t.issue("target.max_cost_usd")).toBeNull();
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ name: "nightly" }]);
  });
  // The server starts a schedule again from now whenever an edit names its source: an edit of the name alone must not.
  it("saves a name alone with no source in the PATCH, so the schedule keeps its times", async () => {
    // A start the server set when it was made (to the second) reads back to the second.
    const every: Trigger = { ...NIGHTLY, source: { kind: "schedule", every_s: 300, start_at: "2026-11-04T00:07:31Z" } };
    const { v2, calls } = server({ triggers: [every] });
    const t = await open(v2, { trigger: "trg_1", edit: true });
    await t.set("name", "nightly");
    expect(t.text()).not.toContain("Changing when restarts the schedule from now.");
    await t.click(/^Save changes$/);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ name: "nightly" }]);
  });
  // The hint under a time says the instant the save sends: for a time left alone in a clock change's repeated hour, the
  // instant it was read with, not the first pass its wall time reads as.
  it("says under a time left alone the instant the save keeps", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const once: Trigger = { ...NIGHTLY, source: { kind: "schedule", at: "2027-11-07T09:30:00Z" } };
    const t = await open(server({ triggers: [once] }).v2, { trigger: "trg_1", edit: true });
    expect(t.text()).toContain("= Nov 7, 9:30 AM UTC");
    act(() => root?.unmount());
    const every: Trigger = { ...NIGHTLY, source: { kind: "schedule", every_s: 300, start_at: "2027-11-07T09:30:00Z" } };
    const u = await open(server({ triggers: [every] }).v2, { trigger: "trg_1", edit: true });
    expect(u.text()).toContain("= Nov 7, 9:30 AM UTC");
  });
  it("says a changed when restarts the schedule from now", async () => {
    const t = await open(server().v2, { trigger: "trg_1", edit: true });
    await t.set("cron", "0 2 * * *");
    expect(t.text()).toContain("Changing when restarts the schedule from now.");
  });
  it("opens with its fields, and saves only what changed", async () => {
    const { v2, calls } = server();
    const t = await open(v2, { trigger: "trg_1", edit: true });
    // Its cron line read back in words: every day at 01:30, in its own zone.
    expect(valueOf(picker(t.host, "Runs")!)).toBe("daily");
    expect(t.host.querySelector<HTMLInputElement>('[data-schedule-when] input[type="time"]')!.value).toBe("01:30");
    expect(valueOf(picker(t.host, "Time zone")!)).toBe("America/Los_Angeles");
    expect((t.host.querySelector('[name="maxCost"]') as HTMLInputElement).value).toBe("2");
    await t.set("maxCost", "3");
    await t.click(/^Save changes$/);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ target: { kind: "start_run", agent_id: "triage", input: { content: "Triage last night's issues." }, max_cost_usd: 3 } }]);
    expect(t.went).toEqual(["#/triggers/trg_1"]);
  });
});

// Tester findings on the New schedule form (11-09): an empty cost cap means the agent's own default, so the field's
// placeholder says that default as served (definition.max_cost_usd), never a made-up example; and a one time is to the
// minute, so its field asks for no seconds.
describe("every create form's run target", () => {
  // The agent, what each run is asked and (with no default cap on the agent) the cap are required on every form: the
  // email form marks them as the schedule, webhook and feed forms do.
  for (const kind of ["schedule", "webhook", "feed", "email"] as const) {
    it(`the ${kind} form marks its agent and what each run is asked required, and its cap optional`, async () => {
      const t = await open(server().v2, { trigger: null, kind });
      const labels = [...t.host.querySelectorAll("label")].map((l) => l.textContent ?? "").filter((x) => /^(Agent|Each run is asked|Cost cap)/.test(x));
      expect(labels).toEqual(["Agent *", "Each run is asked *", "Cost cap, US dollars a run"]);
    });
  }
});

describe("the New schedule form's cost cap and one time", () => {
  const cap = (host: Element) => host.querySelector<HTMLInputElement>('input[name="maxCost"]')!;

  it("an agent with a default cap: the cap field's placeholder is that default, as money", async () => {
    const t = await open(server().v2, { trigger: null });
    await t.set("agent", "story");
    expect(cap(t.host).getAttribute("placeholder")).toBe("$0.50, the agent's default");
  });

  it("an agent with none: no placeholder at all, never an example", async () => {
    const t = await open(server().v2, { trigger: null });
    expect(cap(t.host).hasAttribute("placeholder")).toBe(false);
    await t.set("agent", "triage");
    expect(cap(t.host).hasAttribute("placeholder")).toBe(false);
  });

  it("a one time and an interval's start are to the minute; the time sent keeps its shape", async () => {
    const s = server();
    const t = await open(s.v2, { trigger: null });
    await t.choose("at");
    expect(t.host.querySelector<HTMLInputElement>('input[name="at"]')!.step).toBe("60");
    await t.set("name", "kyb-once");
    await t.set("at", "2026-11-09T15:43");
    await t.set("agent", "triage");
    await t.set("content", "Run KYB.");
    await t.set("maxCost", "2");
    await t.click(/^Create schedule$/);
    expect((s.calls.find((c) => c.method === "POST")!.body as { source: unknown }).source).toEqual({ kind: "schedule", at: "2026-11-09T15:43:00Z" });
    act(() => root?.unmount()); document.body.innerHTML = "";
    const every = await open(server().v2, { trigger: null });
    await every.choose("every");
    expect(every.host.querySelector<HTMLInputElement>('input[name="startAt"]')!.step).toBe("60");
  });

  it("the webhook form says the agent's default the same way (the GitHub form shares the helper)", async () => {
    const t = await open(server().v2, { trigger: null, kind: "webhook" });
    await t.set("agent", "story");
    expect(cap(t.host).getAttribute("placeholder")).toBe("$0.50, the agent's default");
  });

  it("the cap field is wide enough for its placeholder (16rem: 26 characters of 13px monospace and the padding)", async () => {
    const t = await open(server().v2, { trigger: null });
    await t.set("agent", "story");
    expect(cap(t.host).classList.contains("max-w-64")).toBe(true);
    expect(cap(t.host).classList.contains("max-w-40")).toBe(false);
  });
});

// A one-time schedule that has run (its source is a one time `at`, it has a last firing, and no next time) is done: it
// reads "Done · ran <when>" on the list and its page, with no Resume. A paused recurring schedule keeps Resume: done is
// never read from `enabled` alone.
describe("a one-time schedule that has run", () => {
  const ONCE: Trigger = { ...NIGHTLY, id: "trg_once", name: "kyb-once", enabled: false, next_at: null, source: { kind: "schedule", at: "2026-11-09T20:43:00Z" }, last_firing: firing({ nominal_at: "2026-11-09T20:43:00Z", at: "2026-11-09T20:43:01Z" }) };
  const PAUSED: Trigger = { ...NIGHTLY, id: "trg_paused", name: "nightly, paused", enabled: false, next_at: null, last_firing: firing({}) };

  it("reads Done with when it ran on the list, never Paused or no next time", async () => {
    const t = await open(server({ triggers: [ONCE, PAUSED] }).v2, {});
    const once = t.host.querySelector('[data-trigger="trg_once"]')!;
    expect(once.textContent).toContain("Done · ran Nov 9, 8:43 PM");
    expect(once.textContent).not.toContain("Paused");
    expect(once.textContent).not.toContain("No next time");
    expect(t.host.querySelector('[data-trigger="trg_paused"]')!.textContent).toContain("Paused");
  });

  it("on its page: Done with when it ran, no Resume or Pause; Delete stays", async () => {
    const t = await open(server({ triggers: [ONCE] }).v2, { trigger: "trg_once" });
    expect(t.text()).toContain("Done · ran Nov 9, 8:43 PM");
    expect(t.text()).not.toContain("no next time");
    expect(t.button(/^(Resume|Pause)$/)).toBeUndefined();
    expect(t.button(/^Delete$/)).toBeDefined();
  });

  it("a one time still to come (edited to a new time, or run by hand) is not done and keeps Resume", async () => {
    const future: Trigger[] = [
      // Edited to a new time after it ran: its last firing is for the old time.
      { ...ONCE, id: "trg_edited", source: { kind: "schedule", at: "2026-11-20T09:00:00Z" } },
      // A paused one time in the future, run by hand.
      { ...ONCE, id: "trg_manual", source: { kind: "schedule", at: "2026-11-20T09:00:00Z" }, last_firing: firing({ by: "manual", nominal_at: "2026-11-09T21:00:00Z" }) },
    ];
    const list = await open(server({ triggers: future }).v2, {});
    for (const t of future) expect(list.host.querySelector(`[data-trigger="${t.id}"]`)!.textContent).not.toMatch(/Done|time passed/);
    act(() => root?.unmount()); document.body.innerHTML = "";
    for (const t of future) {
      const page = await open(server({ triggers: [t] }).v2, { trigger: t.id });
      expect(page.button(/^Resume$/), t.id).toBeDefined();
      act(() => root?.unmount()); document.body.innerHTML = "";
    }
  });

  it("a one time whose time passed by the page's clock with no run known (its firing due or failed) never reads ran, and keeps Resume: only the server's started firing hides it", async () => {
    const passed: Trigger[] = [
      { ...ONCE, id: "trg_due", last_firing: firing({ nominal_at: "2026-11-09T20:43:00Z", status: "due" }) },
      { ...ONCE, id: "trg_failed", last_firing: firing({ nominal_at: "2026-11-09T20:43:00Z", status: "failed", error: { code: "run_failed", message: "no model" } }) },
    ];
    const list = await open(server({ triggers: passed }).v2, {});
    for (const t of passed) {
      const row = list.host.querySelector(`[data-trigger="${t.id}"]`)!.textContent;
      expect(row).not.toContain("Done · ran");
      expect(row).toContain("Its time passed");
    }
    act(() => root?.unmount()); document.body.innerHTML = "";
    for (const t of passed) {
      const page = await open(server({ triggers: [t] }).v2, { trigger: t.id });
      expect(page.text()).not.toContain("Done · ran");
      // The browser's clock may run ahead of the server's: Resume stays where only it says the time passed.
      expect(page.button(/^Resume$/), t.id).toBeDefined();
      act(() => root?.unmount()); document.body.innerHTML = "";
    }
  });

  it("run by hand after it was done: its page still reads Done from its firings (no Resume); the list says its time passed", async () => {
    const scheduled = firing({ key: "fir_s", nominal_at: "2026-11-09T20:43:00Z", at: "2026-11-09T20:43:01Z" });
    const manual = firing({ key: "fir_m", by: "manual", nominal_at: "2026-11-09T22:00:00Z", at: "2026-11-09T22:00:01Z" });
    const after: Trigger = { ...ONCE, last_firing: manual };
    const page = await open(server({ triggers: [after], firings: { trg_once: [manual, scheduled] } }).v2, { trigger: "trg_once" });
    expect(page.text()).toContain("Done · ran Nov 9, 8:43 PM");
    expect(page.button(/^(Resume|Pause)$/)).toBeUndefined();
    act(() => root?.unmount()); document.body.innerHTML = "";
    const list = await open(server({ triggers: [after] }).v2, {});
    const row = list.host.querySelector('[data-trigger="trg_once"]')!.textContent;
    expect(row).toContain("Its time passed");
    expect(row).not.toContain("Paused");
  });

  it("a paused recurring schedule keeps Resume", async () => {
    const t = await open(server({ triggers: [PAUSED] }).v2, { trigger: "trg_paused" });
    expect(t.button(/^Resume$/)).toBeDefined();
    expect(t.text()).not.toContain("Done");
  });
});

// QA on the console (11-20): an agent whose input_schema requires fields (a KYB template's company and country) was
// refused by the server ("input.company is required") with no way to give those fields in a trigger form, and several
// agents made from one template read as identical options in the Agent picker. A trigger's run takes the agent's typed
// input as the run bar does (lib/inputForm.ts), and agents that share a name each say their id.
describe("a trigger's typed input and its agent picker", () => {
  const KYB_SCHEMA = { type: "object", properties: { content: { type: "string" }, company: { type: "string", title: "Company" }, country: { type: "string", title: "Country" } }, required: ["company", "country"] };
  const KYB = { agent_id: "kyb_1", kind: "agentic", definition: { name: "KYB due diligence", input_schema: KYB_SCHEMA }, archived_at: null };
  const KYB_2 = { ...KYB, agent_id: "kyb_2" };
  // A schema the fields can't show (an object property): its whole input is typed as JSON.
  const FILTERS = { agent_id: "filters", kind: "agentic", definition: { name: "Filters", input_schema: { type: "object", properties: { filters: { type: "object" } }, required: ["filters"] } }, archived_at: null };
  const agents = [...AGENTS, KYB, KYB_2, FILTERS];
  const fieldBox = (host: Element, key: string) => host.querySelector<HTMLInputElement>(`[data-field="target.input.${key}"] input`)!;

  it("shows the picked agent's typed fields under the message, and sends them beside it", async () => {
    const { v2, calls } = server({ agents });
    const t = await open(v2, { trigger: null });
    await t.set("cron", "30 1 * * *");
    await t.set("agent", "kyb_1");
    // The schema requires company and country, not the message: the message is optional.
    expect(t.text()).toContain("Each run is asked (optional)");
    await t.type(fieldBox(t.host, "company"), "Acme GmbH");
    await t.type(fieldBox(t.host, "country"), "DE");
    await t.set("content", "Check them.");
    await t.set("maxCost", "2");
    await t.click(/^Create schedule$/);
    expect((calls.find((c) => c.method === "POST")!.body as { target: unknown }).target).toEqual({ kind: "start_run", agent_id: "kyb_1", input: { content: "Check them.", company: "Acme GmbH", country: "DE" }, max_cost_usd: 2 });
    expect(t.went).toEqual(["#/triggers/trg_new"]);
  });

  it("says the server's refusal of a typed field at that field", async () => {
    const { v2 } = server({ agents, write: () => refuse([{ field: "target.input.company", reason: "missing", message: "input.company is required" }]) });
    const t = await open(v2, { trigger: null, kind: "webhook" });
    await t.set("agent", "kyb_1");
    await t.type(fieldBox(t.host, "country"), "DE");
    await t.set("maxCost", "2");
    await t.click(/^Create webhook$/);
    const at = t.host.querySelector('[data-field="target.input.company"] [role="alert"]');
    expect(at?.textContent).toBe("Company is required.");
    // Said at the field alone: not again above the form, nor under the message.
    expect(t.text()).not.toContain("input.company is required");
    expect(t.issue("target.input")).toBeNull();
    // Typed, the issue goes.
    await t.type(fieldBox(t.host, "company"), "Acme GmbH");
    expect(t.host.querySelector('[data-field="target.input.company"] [role="alert"]')).toBeNull();
  });

  it("an edited schedule opens with its typed input, and saves it changed without losing what the form doesn't show", async () => {
    const kyb: Trigger = { ...NIGHTLY, target: { kind: "start_run", agent_id: "kyb_1", input: { content: "Check.", company: "Acme GmbH", country: "DE", note: { from: "api" } }, max_cost_usd: 2 } };
    const { v2, calls } = server({ triggers: [kyb], agents });
    const t = await open(v2, { trigger: "trg_1", edit: true });
    expect(fieldBox(t.host, "company").value).toBe("Acme GmbH");
    expect(fieldBox(t.host, "country").value).toBe("DE");
    await t.type(fieldBox(t.host, "country"), "FR");
    await t.click(/^Save changes$/);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ target: { kind: "start_run", agent_id: "kyb_1", input: { content: "Check.", company: "Acme GmbH", country: "FR", note: { from: "api" } }, max_cost_usd: 2 } }]);
  });

  it("an edit that picks another agent sends that agent's input afresh, none of the last agent's keys", async () => {
    const kyb: Trigger = { ...NIGHTLY, target: { kind: "start_run", agent_id: "kyb_1", input: { content: "Check.", company: "Acme GmbH", country: "DE", note: { from: "api" } }, max_cost_usd: 2 } };
    const { v2, calls } = server({ triggers: [kyb], agents });
    const t = await open(v2, { trigger: "trg_1", edit: true });
    await t.set("agent", "triage");
    await t.click(/^Save changes$/);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ target: { kind: "start_run", agent_id: "triage", input: { content: "Check." }, max_cost_usd: 2 } }]);
  });

  it("an edit that picks another agent and then the trigger's own again keeps the input it had, the keys no field shows too", async () => {
    const kyb: Trigger = { ...NIGHTLY, target: { kind: "start_run", agent_id: "kyb_1", input: { content: "Check.", company: "Acme GmbH", country: "DE", note: { from: "api" } }, max_cost_usd: 2 } };
    const { v2, calls } = server({ triggers: [kyb], agents });
    const t = await open(v2, { trigger: "trg_1", edit: true });
    await t.set("agent", "triage");
    await t.set("agent", "kyb_1");
    await t.set("name", "kyb nightly");
    await t.click(/^Save changes$/);
    // Before: the stored input went with the first pick, so the target was sent again without note (no field shows it).
    expect(t.issue("target.input")).toBeNull();
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ name: "kyb nightly" }]);
  });

  it("a name changed alone leaves a typed input as it is", async () => {
    const kyb: Trigger = { ...NIGHTLY, target: { kind: "start_run", agent_id: "kyb_1", input: { company: "Acme GmbH", country: "DE" }, max_cost_usd: 2 } };
    const { v2, calls } = server({ triggers: [kyb], agents });
    const t = await open(v2, { trigger: "trg_1", edit: true });
    await t.set("name", "kyb nightly");
    await t.click(/^Save changes$/);
    expect(t.issue("target.input")).toBeNull();
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ name: "kyb nightly" }]);
  });

  it("says on a trigger's JSON input that what comes with each run is added to its content", async () => {
    for (const kind of ["webhook", undefined] as const) {
      const t = await open(server({ agents }).v2, { trigger: null, ...(kind ? { kind } : {}) });
      await t.set("agent", "filters");
      expect(t.text()).toContain('is added to its "content"');
      act(() => root?.unmount()); document.body.innerHTML = "";
    }
  });

  it("takes an agent's whole input as JSON when its schema can't be shown as fields, and keeps it on an edit", async () => {
    const { v2, calls } = server({ agents });
    const n = await open(v2, { trigger: null });
    await n.set("cron", "30 1 * * *");
    await n.set("agent", "filters");
    const box = n.host.querySelector<HTMLTextAreaElement>('textarea[name="input"]')!;
    expect(JSON.parse(box.value)).toEqual({ filters: {} });
    await n.type(box, '{"filters": {"risk": "high"}}');
    await n.set("maxCost", "2");
    await n.click(/^Create schedule$/);
    expect((calls.find((c) => c.method === "POST")!.body as { target: { input: unknown } }).target.input).toEqual({ filters: { risk: "high" } });
    act(() => root?.unmount()); document.body.innerHTML = "";
    const made: Trigger = { ...NIGHTLY, target: { kind: "start_run", agent_id: "filters", input: { filters: { risk: "high" }, content: "Look." }, max_cost_usd: 2 } };
    const e = server({ triggers: [made], agents });
    const u = await open(e.v2, { trigger: "trg_1", edit: true });
    expect(JSON.parse(u.host.querySelector<HTMLTextAreaElement>('textarea[name="input"]')!.value)).toEqual({ filters: { risk: "high" }, content: "Look." });
    await u.set("name", "filtered");
    await u.click(/^Save changes$/);
    expect(e.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ name: "filtered" }]);
  });

  it("a trigger's page says its typed input beside the message", async () => {
    const kyb: Trigger = { ...NIGHTLY, target: { kind: "start_run", agent_id: "kyb_1", input: { content: "Check.", company: "Acme GmbH", country: "DE" }, max_cost_usd: 2 } };
    const t = await open(server({ triggers: [kyb], agents }).v2, { trigger: "trg_1" });
    const given = t.host.querySelector("[data-input]")!;
    expect([...given.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["company: Acme GmbH", "country: DE"]);
    expect(t.text()).toContain("Check.");
  });

  it("names each agent that shares its name by its id too, in every trigger form's picker; a name of its own stays as it is", async () => {
    for (const kind of [undefined, "webhook"] as const) {
      const t = await open(server({ agents }).v2, { trigger: null, ...(kind ? { kind } : {}) });
      const labels = (await optionsOf(picker(t.host, "Agent")!)).map((o) => o.text);
      expect(labels).toContain("KYB due diligence (kyb_1)");
      expect(labels).toContain("KYB due diligence (kyb_2)");
      expect(labels).not.toContain("KYB due diligence");
      expect(labels).toContain("Triage");
      expect(labels).toContain("Refund flow (workflow)");
      act(() => root?.unmount()); document.body.innerHTML = "";
    }
  });
});
