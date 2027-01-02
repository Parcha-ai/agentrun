import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messageFeatures } from "@/fixtures";
import { LiveRun } from "./LiveRun";
import { ClientError } from "@/lib/client";
import { cost } from "@/lib/format";
import type { Run, TimelinePage } from "@/lib/v2";

// Archive's answer can describe the run as it was before a newer read landed: the page keeps the newer state and takes
// only the archive fields from the answer, then reads the run again.
import escalated from "@/fixtures/run.escalated.graph.json";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); });

const at = (status: Run["status"], archived: boolean): Run => ({ sha: null, updated_at: "2026-11-04T00:00:00Z", poll_after_ms: 0, place: { mode: "runner" }, learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
  run_id: "r1", agent_id: "calc", agent_version: 1, revision: "rv1", kind: "agentic", status, state: status === "working" ? "working" : "idle", title: "What is two and two?",
  created_at: "2026-10-30T06:00:00Z", ended_at: status === "working" ? null : "2026-10-30T06:00:03Z", result: null, error: null, cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, archived_at: archived ? "2026-11-01T07:00:00Z" : null,
});
const final = (status: Run["status"]): TimelinePage => ({ cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, run_id: "r1", status, state: "idle", rows: [], drop: [], reset: true, unchanged: false, final: true, has_more: false, next_after: 1 });

describe("LiveRun readback and timeline lifetime", () => {
  const working = at("working", false);
  const files = { run_id: "r1", files: [], complete: true, truncated: false };
  const page = (rows: TimelinePage["rows"], next = 1): TimelinePage => ({
    ...final("working"), state: "working", rows, next_after: next, final: false,
  });
  const row = (seq: number, kind: "tool_approval_requested" | "tool_result", summary: string): TimelinePage["rows"][number] => ({
    id: `e${seq}`, seq, kind, summary, text: null, timestamp: "2026-11-04T00:00:00Z", created_at: "2026-11-04T00:00:00Z",
    agent_label: null, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null,
  });
  const approval = row(1, "tool_approval_requested", "Allow the first tool?");
  const result = row(2, "tool_result", "The tool finished");

  function held<T>() {
    let give!: (value: T) => void, refuse!: (error: Error) => void;
    const promise = new Promise<T>((resolve, reject) => { give = resolve; refuse = reject; });
    return { promise, give, refuse };
  }

  async function mount({ messaging = false, run = working, initialRows = [], getRun, actions = {} }: {
    messaging?: boolean;
    run?: Run;
    initialRows?: TimelinePage["rows"];
    getRun?: () => Promise<Run>;
    actions?: Record<string, unknown>;
  } = {}) {
    vi.useFakeTimers();
    const seen: string[] = [];
    let deliver: ((value: TimelinePage) => void) | undefined;
    const v2 = {
      getRun: () => { seen.push("run"); return getRun?.() ?? Promise.resolve(run); },
      listFiles: async () => { seen.push("files"); return files; },
      listRevisions: async () => ({ revisions: messaging ? [{ revision: "rv1", definition: { harness: "pi" } }] : [], next_cursor: null }),
      getTimeline: (_id: string, { after, signal }: { after?: number; signal: AbortSignal }) => {
        if (after === undefined) {
          seen.push("follow");
          signal.addEventListener("abort", () => seen.push("abort"), { once: true });
          return Promise.resolve(page(initialRows));
        }
        const next = held<TimelinePage>();
        deliver = next.give;
        signal.addEventListener("abort", () => next.refuse(new Error("timeline aborted")), { once: true });
        return next.promise;
      },
      ...actions,
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: messaging ? { features: { messages: messageFeatures }, harnesses: [{ id: "pi", steer: true }] } : null, agentName: () => "Calc", onChanged: () => seen.push("notify") }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    seen.length = 0;
    const click = (label: string) => act(async () => {
      const control = [...host.querySelectorAll<HTMLElement>("button, [role=tab]")].find((node) => node.textContent?.trim() === label);
      expect(control, label).toBeDefined();
      control!.click();
    });
    const publish = (rows: TimelinePage["rows"]) => act(async () => {
      expect(deliver).toBeTypeOf("function");
      const send = deliver!;
      deliver = undefined;
      send(page(rows, 2));
      await vi.advanceTimersByTimeAsync(250);
    });
    return { host, seen, click, publish };
  }

  it("names the imported source and offers neither a message nor a start when connector launch is off", async () => {
    const run = { ...at("completed", false), imported_from: { source: "codex" as const, session: "example" } };
    const native = { connected: false, capabilities: { launch: false } };
    const listRevisions = vi.fn(async () => ({ revisions: [
      { revision: "rv2", current: true, definition: { native } },
      { revision: run.revision, current: false, definition: {} },
    ], next_cursor: null }));
    const { host } = await mount({ run, messaging: true, actions: { listRevisions, getTimeline: async () => final("completed") } });
    expect(listRevisions).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("This run was imported from codex: it is history, not run here, so it takes no message.");
    expect(host.textContent).not.toContain("Start a new run");
    expect(host.querySelector("textarea")).toBeNull();
  });

  const rowChanges = [
    { name: "an approval id change reads the run once", before: [approval], after: [{ ...approval, id: "e7", seq: 7 }], count: 1 },
    { name: "an approval summary change reads the run once", before: [approval], after: [{ ...approval, summary: "Allow the edited tool?" }], count: 1 },
    { name: "a growing tool-result count reads the run once", before: [approval], after: [approval, result], count: 1 },
    { name: "the same approval signature and result count do not read the run", before: [approval, result], after: [approval, { ...result, summary: "Updated output" }], count: 0 },
    { name: "the same approval signature and a shrinking result count do not read the run", before: [approval, result], after: [approval], count: 0 },
    { name: "one page changing an approval and adding a result reads the run twice", before: [approval], after: [{ ...approval, summary: "Allow the edited tool?" }, result], count: 2 },
  ];
  for (const { name, before, after, count } of rowChanges) {
    it(name, async () => {
      const view = await mount({ initialRows: before });
      await view.publish(after);
      expect(view.seen).toEqual(Array.from({ length: count }, () => ["run", "files"]).flat());
    });
  }

  it.each([
    { action: "stop", first: "Stop", confirm: undefined, refused: false },
    { action: "cancel", first: "Cancel run", confirm: "Yes, cancel", refused: true },
  ])("$action reads back before restarting and notifying (refused=$refused)", async ({ action, first, confirm, refused }) => {
    const write = held<void>(), read = held<Run>();
    let afterWrite = false;
    const called = vi.fn(() => write.promise);
    const view = await mount({ getRun: () => afterWrite ? read.promise : Promise.resolve(working), actions: { [action]: called } });
    await view.click(first);
    if (confirm) await view.click(confirm);
    expect(called).toHaveBeenCalledExactlyOnceWith("r1");
    expect(view.seen).toEqual([]);
    afterWrite = true;
    await act(async () => { if (refused) write.refuse(new Error("Already ended")); else write.give(undefined); });
    expect(view.seen).toEqual(["run", "files"]);
    if (refused) expect(view.host.textContent).toContain("Already ended");
    await act(async () => { read.give(working); });
    expect(view.seen).toEqual(["run", "files", "notify", "abort", "follow"]);
  });

  it("offers Unarchive after a run-only read and restores the box on unarchive", async () => {
    const both: Run = { ...at("working", true), archived_with: "both" };
    let current = both;
    const view = await mount({ messaging: true, getRun: async () => current, actions: {
      unarchiveRun: async () => (current = working),
    } });
    expect(view.host.textContent).toContain("Its agent is archived.");
    expect(view.host.querySelector("#composer")).toBeNull();
    current = { ...both, archived_with: "run" };
    await view.publish([result]);
    await view.click("Unarchive");
    expect(view.host.querySelector("#composer")).not.toBeNull();
  });

  it("shows the agent archive from Archive while the read is pending", async () => {
    const read = held<Run>();
    let archived = false;
    const both = { ...at("working", true), archived_with: "both" as const };
    const view = await mount({ messaging: true, getRun: () => archived ? read.promise : Promise.resolve(working),
      actions: { archiveRun: async () => { archived = true; return both; } } });
    await view.click("Archive");
    expect(view.host.textContent).toContain("Its agent is archived.");
    await act(async () => { read.give(both); });
  });

  it("archive notifies after the snapshot without restarting the timeline", async () => {
    const write = held<Run>(), read = held<Run>();
    let afterWrite = false;
    const view = await mount({ getRun: () => afterWrite ? read.promise : Promise.resolve(working), actions: { archiveRun: () => write.promise } });
    await view.click("Archive");
    expect(view.seen).toEqual([]);
    afterWrite = true;
    const archived = at("working", true);
    await act(async () => { write.give(archived); });
    expect(view.seen).toEqual(["run", "files"]);
    await act(async () => { read.give(archived); });
    expect(view.seen).toEqual(["run", "files", "notify"]);
  });

  it("a retry restarts the timeline while the first snapshot is held and does not notify", async () => {
    const read = held<Run>();
    let retrying = false;
    const view = await mount({ getRun: () => retrying ? read.promise : Promise.reject(new Error("Unavailable")) });
    expect(view.host.textContent).toContain("Unavailable");
    retrying = true;
    await view.click("Try again");
    expect(view.seen).toEqual(["run", "files", "abort", "follow"]);
    await act(async () => { read.give(working); });
    expect(view.host.textContent).toContain(working.title);
    expect(view.seen).toEqual(["run", "files", "abort", "follow"]);
  });

  it("take-over answers and restarts while the snapshot is held, then notifies", async () => {
    const desktop = { ...working, computer: { kind: "desktop", provider: "e2b", state: "ready" } } as Run;
    const write = held<{ hold: "pending" }>(), read = held<Run>();
    let afterWrite = false;
    const view = await mount({ getRun: () => afterWrite ? read.promise : Promise.resolve(desktop), actions: {
      runComputer: async () => ({ state: "live", kind: "desktop", viewer: "/v2/runs/r1/computer/live/v/demo", hold: "agent" }),
      takeOverComputer: () => write.promise,
      computers: async () => ({ kinds: [] }),
    } });
    await view.click("Screen");
    const screen = () => view.host.querySelector('section[aria-label="Screen"]')?.textContent;
    expect(screen()).toContain("The agent drives");
    await view.click("Take over");
    expect(view.seen).toEqual([]);
    afterWrite = true;
    await act(async () => { write.give({ hold: "pending" }); });
    expect(view.seen).toEqual(["run", "files", "abort", "follow"]);
    expect(screen()).toContain("Yours after the agent's step");
    await act(async () => { read.give(desktop); });
    expect(view.seen).toEqual(["run", "files", "abort", "follow", "notify"]);
  });

  it("an earlier snapshot that finishes last cannot replace the newer run", async () => {
    const old = held<Run>(), fresh = held<Run>();
    const reads = [old.promise, fresh.promise];
    let afterPage = false;
    const view = await mount({ getRun: () => afterPage ? reads.shift()! : Promise.resolve(working), initialRows: [approval] });
    afterPage = true;
    await view.publish([{ ...approval, summary: "Allow the edited tool?" }, result]);
    expect(view.seen).toEqual(["run", "files", "run", "files"]);
    await act(async () => { fresh.give({ ...working, title: "Latest snapshot" }); });
    await act(async () => { old.give({ ...working, title: "Older snapshot" }); });
    expect(view.host.textContent).toContain("Latest snapshot");
    expect(view.host.textContent).not.toContain("Older snapshot");
  });
});

describe("LiveRun's Archive", () => {
  it("an answer that says the run still works never puts back a state the page has read since; the run is read again", async () => {
    let reads = 0, archived = false;
    const v2 = {
      // The first read: still working. Every read after it: completed, and archived once the write was taken.
      getRun: async () => (++reads === 1 ? at("working", false) : at("completed", archived)),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      getTimeline: async () => final("completed"),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      // The archive's answer was made before the run ended.
      archiveRun: async () => { archived = true; return at("working", true); },
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })));
    const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    const button = (label: RegExp) => [...host.querySelectorAll("button")].find((b) => label.test((b.textContent ?? "").trim()));
    await settle();
    expect(host.textContent).toContain("Resting");
    await act(async () => { button(/^Archive$/)!.click(); });
    await settle();
    expect(button(/^Unarchive$/)).toBeTruthy();
    expect(host.textContent).toContain("Resting");
    expect(host.textContent).not.toContain("Working");
    expect(reads).toBeGreaterThan(2);
  });
});

// A run ends before its learning does: the page reads it again until its learning settles, so the header says what it
// kept as soon as it has, with no reload.
describe("LiveRun, a run whose learning is still deciding", () => {
  it("reads the ended run again until its learning is kept, then shows Learned 1 workflow", async () => {
    let reads = 0;
    const learning = (n: number): Run["learning"] => (n < 3 ? { detail: null, at: "2026-11-03T16:52:09Z", state: "reflecting", reason: null } : { detail: null, at: "2026-11-03T16:52:09Z", state: "merged", reason: null, workflows: [{ file: "workflows/try-it-first/workflow.json", name: "try-it-first" }] });
    const v2 = {
      getRun: async () => ({ ...at("completed", false), learning: learning(++reads) }),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      getTimeline: async () => final("completed"),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })));
    const header = () => host.querySelector("header")?.textContent ?? "";
    for (let i = 0; i < 40 && !header().includes("Looking back"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(header()).toContain("Looking back");
    for (let i = 0; i < 300 && !header().includes("Learned 1 workflow"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(header()).toContain("Learned 1 workflow");
    expect(header()).not.toContain("Looking back");
    const settled = reads;
    await act(async () => { await new Promise((r) => setTimeout(r, 2300)); });
    expect(reads).toBe(settled);
  }, 15_000);
});

// The header and the timeline say the same: once the run's learning moves, its timeline is read again, so the look-back's
// step says what it kept as the header does, and what it did behind it is the server's newest.
describe("LiveRun, its header and its timeline", () => {
  it("reads the timeline again when the run's learning moves: the look-back's step and the header agree", async () => {
    let reads = 0, timelines = 0;
    const learning = (n: number): Run["learning"] => (n < 3 ? { detail: null, at: "2026-11-03T16:52:09Z", state: "reflecting", reason: null } : { detail: null, at: "2026-11-03T16:52:09Z", state: "merged", reason: null, workflows: [{ file: "workflows/try-it-first/workflow.json", name: "try-it-first" }] });
    // The run's learning row, as the server has it at each read of the timeline: it moves in place.
    const ending = (): TimelinePage["rows"] => {
      const merged = reads >= 3;
      const detail = merged ? "Learned 1 workflow: try-it-first" : "Checking the workflow it compiled…";
      return [
        { created_at: "2026-10-28T19:33:16.118Z", tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, id: "l1", seq: 1, kind: "user_message", agent_label: "learning", summary: "Looking back on this run.", text: "Looking back on this run.", timestamp: "2026-10-30T06:00:04Z", tool_name: null },
        { id: "learning", seq: 2, kind: "learning", agent_label: "learning", summary: detail, text: detail, timestamp: "2026-10-30T06:00:05Z", tool_name: null, learning: { state: merged ? "merged" : "reflecting", reason: null, detail } } as TimelinePage["rows"][number],
      ];
    };
    const v2 = {
      getRun: async () => ({ ...at("completed", false), learning: learning(++reads) }),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      getTimeline: async () => { timelines++; return { ...final("completed"), rows: ending() }; },
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })));
    const header = () => host.querySelector("header")?.textContent ?? "";
    for (let i = 0; i < 40 && !header().includes("Looking back"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    const tab = [...host.querySelectorAll('[role="tab"]')].find((b) => b.textContent === "Timeline") as HTMLButtonElement;
    await act(async () => { tab.click(); });
    for (let i = 0; i < 300 && !header().includes("Learned 1 workflow"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    for (let i = 0; i < 40 && !(host.querySelector("ol")?.textContent ?? "").includes("kept 1 workflow"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    expect(header()).toContain("Learned 1 workflow");
    const step = [...host.querySelectorAll("ol > li")].find((li) => li.textContent?.includes("Looked back"))!;
    expect(step.textContent).toContain("Looked back: kept 1 workflow (try-it-first)");
    await act(async () => { step.querySelector("button")!.click(); });
    expect(step.querySelector("pre")!.textContent).toContain("Learned 1 workflow: try-it-first");
    expect(step.querySelector("pre")!.textContent).not.toContain("Checking the workflow it compiled");
    expect(timelines).toBeGreaterThan(1);
  }, 15_000);
});

// A run paused at its spend cap is raised from its page: one PATCH with the server's suggested cap prefilled, then
// the run is read again, so the pause and the raise give way to the run going on.
describe("LiveRun, a run paused at its spend cap", () => {
  it("Raise the cap and continue sends the server's suggested cap once and reads the run again: the pause is gone", async () => {
    let raised = false, reads = 0;
    const raises: unknown[] = [];
    const paused: Run = { ...at("working", false), status: "input_required", state: "waiting", ended_at: null,
      cost: { usd: 0, basis: "estimate", charge_state: null, cap_usd: 0.05 },
      pending: { kind: "budget", cap_usd: 0.05, spent_usd: 0, needs_usd: 0.1024, suggested_cap_usd: 2, said: "Not sent: the cap is reached.", at: "2026-11-04T20:08:05.127Z" } };
    const v2 = {
      getRun: async () => { reads++; return raised ? { ...at("working", false), state: "working" } : paused; },
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      getTimeline: async () => ({ ...final("input_required"), state: "waiting", final: false }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      raiseCap: async (id: string, usd: number) => { raises.push([id, usd]); raised = true; return { run_id: id, max_cost_usd: usd, resumed: true, message_id: "m1", status: "input_required", state: "waiting" }; },
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })));
    const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    await settle();
    expect(host.textContent).toContain("Paused at its $0.05 spend cap");
    expect((host.querySelector('form[aria-label="Raise the cap"] input[aria-label="New cap in dollars"]') as HTMLInputElement | null)?.value).toBe("2");
    const before = reads;
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent === "Raise the cap and continue")!;
    await act(async () => { button.click(); });
    await settle();
    expect(raises).toEqual([["r1", 2]]);
    expect(reads).toBeGreaterThan(before);
    expect(host.textContent).not.toContain("Paused at its $0.05 spend cap");
    expect(host.querySelector('input[aria-label="New cap in dollars"]')).toBeNull();
  });
});

// A working run's header says its cost of its cap; a raise reads the run again, and the header says the raised cap,
// though the timeline page followed before the raise still carried the old one.
describe("LiveRun, a working run's cap in its header", () => {
  it("reads $0.0059 est. of $1.00, then, after Raise the cap to 2, $0.0059 est. of $2.00", async () => {
    let cap = 1;
    const costAt = () => ({ usd: 0.0059, basis: "estimate" as const, charge_state: null, cap_usd: cap });
    const v2 = {
      getRun: async () => ({ ...at("working", false), cost: costAt() }),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      // Each follow's first page carries the cost (and cap) as it stands when it was read; the next read waits, as a
      // long poll does.
      getTimeline: async (_id: string, { signal }: { signal?: AbortSignal } = {}) => {
        if (signal && read.has(signal)) return new Promise<never>(() => {});
        if (signal) read.add(signal);
        return { ...final("working"), status: "working" as const, state: "working", final: false, cost: costAt() };
      },
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      raiseCap: async (id: string, usd: number) => { cap = usd; return { run_id: id, max_cost_usd: usd, resumed: false, status: "working", state: "working" }; },
    };
    // The follows whose first page was read: each follow has its own signal.
    const read = new WeakSet<AbortSignal>();
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })));
    const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    await settle();
    expect(host.querySelector("header")?.textContent).toContain("$0.0059 est. of $1.00");
    await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Raise the cap")!.click(); });
    const input = host.querySelector('input[aria-label="New cap in dollars"]') as HTMLInputElement;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "2"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { (host.querySelector('form[aria-label="Raise the cap"] button[type="submit"]') as HTMLButtonElement).click(); });
    await settle();
    expect(host.querySelector("header")?.textContent).toContain("$0.0059 est. of $2.00");
    expect(host.querySelector("header")?.textContent).not.toContain("of $1.00");
  });
});

// A working run's cost moves with each priced request: every timeline page carries the run's cost as it stands, and the
// header follows the newest page's, never the first read's (made before any priced request) until the run ends.
describe("LiveRun, a working run's cost", () => {
  it("the header reads the newest timeline page's cost while the run works, not the first read's $0", async () => {
    const zero = { usd: 0, basis: "estimate", charge_state: null, cap_usd: null };
    const priced = { usd: 0.0126, basis: "estimate", charge_state: null, cap_usd: null };
    let pages = 0;
    const v2 = {
      // Every read of the run says working; the first one was made before any priced request, so it says $0.
      getRun: async () => ({ ...at("working", false), cost: zero }),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      // The first page carries the cost as it stands now; the follow-up read then waits, as a long poll does.
      getTimeline: async (_id: string, o: { signal?: AbortSignal }) => (++pages === 1
        ? { cost: priced, run_id: "r1", status: "working", state: "working", rows: [], drop: [], reset: true, unchanged: false, final: false, has_more: false, next_after: 0 } as unknown as TimelinePage
        : new Promise<TimelinePage>((_, reject) => o.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })));
    const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    await settle();
    const header = () => host.querySelector("header")?.textContent ?? "";
    expect(header()).toContain("Working");
    expect(pages).toBeGreaterThanOrEqual(1);
    // In the header's own words for each figure: the page's $0.0126, never the first read's $0.
    expect(cost(priced as Run["cost"])).not.toBe(cost(zero as Run["cost"]));
    expect(header()).toContain(cost(priced as Run["cost"]));
    expect(header()).not.toContain(cost(zero as Run["cost"]));
  });
  it("says no cost of a queued workflow, though its graph is read and adds up to $0", async () => {
    const zero = { usd: 0, basis: "estimate", charge_state: null, cap_usd: 2 };
    const queued = { ...at("working", false), kind: "workflow" as const, status: "queued" as const, cost: zero };
    const v2 = {
      getRun: async () => queued,
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      getRunGraph: async () => ({ ...escalated.body, nodes: [], edges: [], decisions: [], totals: { cost_usd: 0, decisions: 0, effects: 0, elapsed_ms: 0 }, run: { ...escalated.body.run, status: "queued", paused: false, endedAt: null } }),
      getTimeline: (_id: string, o: { signal?: AbortSignal }) => new Promise<TimelinePage>((_, reject) => o.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })));
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const header = host.querySelector("header")?.textContent ?? "";
    expect(header).toContain("Waits for a free place.");
    expect(header).toContain("cap $2.00");
    // The graph's own bar, on the tab that opens first, says none either.
    expect(host.textContent).toContain("Elapsed");
    expect(host.textContent).not.toContain("$0");
  });
  it("follows each later page's cost while the run works, then the run's own read once it ends", async () => {
    // Fake timers: the follow loop's pause between reads is stepped through, never waited for.
    vi.useFakeTimers();
    const at$ = (usd: number) => ({ usd, basis: "estimate", charge_state: null, cap_usd: null });
    const page = (usd: number, status: Run["status"]) => ({ cost: at$(usd), run_id: "r1", status, state: status === "working" ? "working" : "idle", rows: [], drop: [], reset: false, unchanged: false, final: status !== "working", has_more: false, next_after: 0 }) as unknown as TimelinePage;
    // The pages, one per read: the test hands each out in turn.
    const waiting: ((p: TimelinePage) => void)[] = [];
    let ended = false;
    const v2 = {
      getRun: async () => (ended ? { ...at("completed", false), cost: at$(0.08) } : { ...at("working", false), cost: at$(0) }),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      getTimeline: () => new Promise<TimelinePage>((resolve) => { waiting.push(resolve); }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })));
    const step = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const header = () => host.querySelector("header")?.textContent ?? "";
    // The follow loop keeps a short pause between reads: step past it until it asks for the next page, then hand that one out.
    const hand = async (p: TimelinePage) => {
      for (let i = 0; i < 20 && !waiting.length; i++) await step(50);
      expect(waiting.length).toBeGreaterThan(0);
      waiting.shift()!(p);
      for (let i = 0; i < 5; i++) await step(0);
    };
    await hand(page(0.0126, "working"));
    expect(header()).toContain(cost(at$(0.0126) as Run["cost"]));
    await hand(page(0.05, "working"));
    expect(header()).toContain(cost(at$(0.05) as Run["cost"]));
    expect(header()).not.toContain(cost(at$(0.0126) as Run["cost"]));
    // The run ends: its own read (at its end) has the final figure, which the header shows, not the last page's.
    ended = true;
    await hand(page(0.09, "completed"));
    expect(header()).toContain("Resting");
    expect(header()).toContain(cost(at$(0.08) as Run["cost"], { ended: true }));
    expect(header()).not.toContain(cost(at$(0.09) as Run["cost"]));
  });
  it("reads a cancelled run again once it is over, and says by itself that its last files may be missing", async () => {
    vi.useFakeTimers();
    const message = "The run's final sync did not finish within 45 s, so files written in its computer since the last sync may be missing from the run's folder.";
    const page = (over: Partial<TimelinePage>): TimelinePage => ({ ...final("cancelled"), reset: false, ...over });
    const waiting: ((p: TimelinePage) => void)[] = [];
    let over = false;
    const onChanged = vi.fn();
    const v2 = {
      getRun: async () => (over ? { ...at("cancelled", false), folder_sync_failed: { reason: "timeout", message, at: "2026-10-30T06:01:03Z" } } : { ...at("cancelled", false), ended_at: null }),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      getTimeline: () => new Promise<TimelinePage>((resolve) => { waiting.push(resolve); }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc", onChanged })));
    const step = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const hand = async (p: TimelinePage) => {
      for (let i = 0; i < 20 && !waiting.length; i++) await step(50);
      expect(waiting.length).toBeGreaterThan(0);
      waiting.shift()!(p);
      for (let i = 0; i < 5; i++) await step(0);
    };
    // Cancelled at once; its files are still being copied out, for up to a minute.
    await hand(page({ final: false }));
    expect(host.textContent).toContain("This run was cancelled.");
    expect(host.textContent).not.toContain(message);
    expect(onChanged).not.toHaveBeenCalled();
    over = true;
    await hand(page({ final: true }));
    expect(host.querySelector('[aria-label="Files may be missing"]')?.textContent ?? "").toContain(message);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});

describe("LiveRun, a run that moves from one wait to the next", () => {
  // A hand-back answers the agent's browser ask, and the agent asks its next question at once: the run is input_required
  // and waiting before and after, and a timeline read (the server samples the run about once a second) can miss the
  // working moment between. The page's new rows are what say the wait moved: the run is read again, so the hand-over's
  // card goes and the question takes its place. The page carries no `pending` of its own.
  const browserAsk = { kind: "browser", instruction: "Sign in with your own account", completion_condition: "the page shows you are signed in", asked_at: "2026-11-10T07:35:40Z", expires_at: "2026-11-10T07:50:40Z" };
  const question = { kind: "question", question: "Shall I go on?", asked_at: "2026-11-10T07:35:43Z" };
  const row = (id: number, kind: string, summary: string) => ({ id: `e${id}`, seq: id, kind, summary, timestamp: "2026-11-10T07:35:40Z" } as never);
  const page = (next: number, rows: TimelinePage["rows"], { status = "input_required", state = "waiting", unchanged = false }: { status?: Run["status"]; state?: Run["state"]; unchanged?: boolean } = {}): TimelinePage =>
    ({ cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, run_id: "r1", status, state, rows, drop: [], reset: next === 1, unchanged, final: false, has_more: false, next_after: next });

  /** The run page over a run the test moves: `run()` is what each read of it gives, and each timeline read takes the next
   *  page `push` gives (the long poll waits for one). `reads()`, how many times the run was read. */
  async function mounted(run: () => Run, first: TimelinePage) {
    let reads = 0;
    const pages: TimelinePage[] = [first];
    let waiter: ((next: TimelinePage) => void) | undefined;
    const push = (next: TimelinePage) => { if (waiter) { const take = waiter; waiter = undefined; take(next); } else pages.push(next); };
    const v2 = {
      getRun: async () => { reads++; return run(); },
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      getTimeline: (_id: string, options?: { signal?: AbortSignal }) => {
        const next = pages.shift();
        if (next) return Promise.resolve(next);
        return new Promise<TimelinePage>((resolve, reject) => { waiter = resolve; options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); });
      },
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Drive" })));
    const settle = async () => { for (let i = 0; i < 12; i++) await act(async () => { await new Promise((r) => setTimeout(r, 40)); }); };
    await settle();
    return { host, push, settle, reads: () => reads };
  }
  const waitingOn = (pending: unknown): Run => ({ ...at("working", false), status: "input_required", state: "waiting", ended_at: null, pending } as never);

  it("reads the run again when a page brings new rows while it waits, though its status and state are the same", async () => {
    let moved = false;
    const page1 = mounted(() => waitingOn(moved ? question : browserAsk), page(1, [row(1, "waiting", "Waiting for you: the hand-over")]));
    const { host, push, settle, reads } = await page1;
    expect(host.textContent).toContain("Sign in with your own account");
    const before = reads();
    // The person hands back; the agent asks its question. The next page: the same status and state, new rows (the
    // question's waiting row among them, as the server serves it after the call's result).
    moved = true;
    push(page(4, [row(2, "phase", "You handed the browser back"), row(3, "tool_use", "Asked you a question"), { id: "e4", seq: 4, kind: "waiting", summary: "Waiting for you: Shall I go on?", text: "Shall I go on?", timestamp: "2026-11-10T07:35:43Z" } as never]));
    await settle();
    expect(reads()).toBeGreaterThan(before);
    // The hand-over's card is gone, and the agent's question shows where the person answers it.
    expect(host.textContent).not.toContain("Sign in with your own account");
    const asks = host.querySelector('section[aria-label="The agent asks"]');
    expect(asks?.textContent).toContain("Shall I go on?");
  });

  it("an unchanged page while the run waits reads nothing again", async () => {
    const { push, settle, reads } = await mounted(() => waitingOn(browserAsk), page(1, [row(1, "waiting", "Waiting for you: the hand-over")]));
    const before = reads();
    // The long poll ran out with nothing new: the same status and state, no rows, unchanged.
    push(page(1, [], { unchanged: true }));
    await settle();
    expect(reads()).toBe(before);
  });

  it("a status or state change still reads the run again, whatever the rows", async () => {
    let working = false;
    const { push, settle, reads } = await mounted(() => (working ? { ...at("working", false), state: "working", pending: null } as never : waitingOn(browserAsk)), page(1, [row(1, "waiting", "Waiting for you: the hand-over")]));
    const before = reads();
    // Answered: the run works again. The page names the new status and state, with nothing new in its rows.
    working = true;
    push(page(1, [], { status: "working", state: "working", unchanged: true }));
    await settle();
    expect(reads()).toBeGreaterThan(before);
  });
});

// A take-over's answer says who drives: the Screen tab shows it as soon as it comes, not after the run's re-read that
// follows it (a slow read held the header back by a second and more, measured live).
describe("LiveRun, a take-over while the run is slow to read", () => {
  it("the Screen tab says the take-over's answer while the run's re-read is still on its way", async () => {
    let reads = 0;
    let slow: (() => void) | undefined;
    const desktop = { ...at("working", false), computer: { kind: "desktop", provider: "e2b", state: "ready" } } as Run;
    const v2 = {
      // The first read answers; every read after it waits until the test lets it go.
      getRun: () => (++reads === 1 ? Promise.resolve(desktop) : new Promise<Run>((resolve) => { slow = () => resolve(desktop); })),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      getTimeline: () => new Promise<TimelinePage>(() => {}),
      runComputer: async () => ({ state: "live", kind: "desktop", viewer: "/v2/runs/r1/computer/live/v/AbCdEfGhIjKlMnOpQrStUv#t=SECRET", hold: "agent" }),
      takeOverComputer: async () => ({ hold: "pending" }),
      computers: async () => ({ kinds: [] }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Drive" })));
    const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label);
    await settle();
    await act(async () => { [...host.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Screen")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await settle();
    const panel = () => host.querySelector('section[aria-label="Screen"]')?.textContent ?? "";
    expect(panel()).toContain("The agent drives");
    await act(async () => { button("Take over")!.click(); });
    await settle();
    expect(slow).toBeTypeOf("function");
    expect(panel()).toContain("Yours after the agent's step");
    await act(async () => { slow!(); });
    await settle();
    expect(panel()).toContain("Yours after the agent's step");
  });

  // The Agent Factory's panel draws this view: its board must read the card again after a take-over or a hand-back, as
  // after a message, and only once the run's own re-read has landed (the board reads what the run now says).
  it("tells its holder once the re-read that follows a take-over has landed, not before", async () => {
    let reads = 0;
    let slow: (() => void) | undefined;
    const desktop = { ...at("working", false), computer: { kind: "desktop", provider: "e2b", state: "ready" } } as Run;
    const v2 = {
      getRun: () => (++reads === 1 ? Promise.resolve(desktop) : new Promise<Run>((resolve) => { slow = () => resolve(desktop); })),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      getTimeline: () => new Promise<TimelinePage>(() => {}),
      runComputer: async () => ({ state: "live", kind: "desktop", viewer: "/v2/runs/r1/computer/live/v/AbCdEfGhIjKlMnOpQrStUv#t=SECRET", hold: "agent" }),
      takeOverComputer: async () => ({ hold: "pending" }),
      computers: async () => ({ kinds: [] }),
    };
    const changed = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Drive", onChanged: changed })));
    const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    await settle();
    await act(async () => { [...host.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Screen")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await settle();
    await act(async () => { [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Take over")!.click(); });
    await settle();
    // The take-over is answered and the run's re-read is still on its way: nothing to read on the board yet.
    expect(slow).toBeTypeOf("function");
    expect(changed).not.toHaveBeenCalled();
    await act(async () => { slow!(); });
    await settle();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  // The same for every other thing a person does here that only reads the run again: a pause or a resume of a
  // workflow from its graph, and an archive. Its card on the board says Working, Waiting or nothing by that read.
  it("tells its holder after a workflow's pause and after an archive, once each one's re-read has landed", async () => {
    const working = { ...at("working", false), kind: "workflow" } as Run;
    const graph = { ...escalated.body, run: { ...escalated.body.run, status: "working", paused: false, endedAt: null } };
    const pauses: string[] = [], archives: string[] = [];
    const v2 = {
      getRun: async () => working,
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      getTimeline: () => new Promise<TimelinePage>(() => {}),
      getRunGraph: async () => graph,
      pauseRun: async (id: string) => { pauses.push(id); return { paused: true, status: "working" }; },
      archiveRun: async (id: string) => { archives.push(id); return { ...working, archived_at: "2026-11-26T06:00:00Z" }; },
    };
    const changed = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Review", onChanged: changed })));
    const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label);
    await settle();
    expect(changed).not.toHaveBeenCalled();
    expect(button("Pause"), "the graph's Pause").toBeTruthy();
    await act(async () => { button("Pause")!.click(); });
    await settle();
    expect(pauses).toEqual(["r1"]);
    expect(changed).toHaveBeenCalledTimes(1);
    await act(async () => { button("Archive")!.click(); });
    await settle();
    expect(archives).toEqual(["r1"]);
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

// A workflow's pause lands at its next step, after the calls in flight end: the run's status stays working until then,
// while the graph says paused at once. A resume is the same the other way. The header says what the graph says.
describe("LiveRun, a workflow's pause and resume", () => {
  it("the header says that it was paused as soon as the pause is answered, and Working as soon as the resume is, as the graph does", async () => {
    let graphRun = { status: "working", paused: false };
    const runStatus = { now: "working" as Run["status"] };
    const v2 = {
      getRun: async () => ({ ...at(runStatus.now, false), kind: "workflow" }) as Run,
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      getTimeline: () => new Promise<TimelinePage>(() => {}),
      getRunGraph: async () => ({ ...escalated.body, run: { ...escalated.body.run, ...graphRun, endedAt: null } }),
      // The server's answers: the pause is taken while the run still works; the resume while it still reads paused.
      pauseRun: async () => { graphRun = { status: "working", paused: true }; return { paused: true, status: "working" }; },
      resumeRun: async () => { graphRun = { status: "paused", paused: false }; return { paused: false, status: "paused" }; },
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Review" })));
    const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label);
    const header = () => host.querySelector("[data-title-block]")!.textContent ?? "";
    await settle();
    expect(header()).toContain("Working");
    await act(async () => { button("Pause")!.click(); });
    await settle();
    // The run's own read still says working: the header follows the graph's pause.
    expect(button("Resume"), "the graph's Resume").toBeTruthy();
    expect(header()).toContain("It was paused. No new step starts until somebody resumes it.");
    expect(header()).not.toContain("Working");
    // The pause has landed; then the resume is answered while the run still reads paused.
    runStatus.now = "paused";
    graphRun = { status: "paused", paused: true };
    await act(async () => { button("Resume")!.click(); });
    await settle();
    expect(button("Pause"), "the graph's Pause").toBeTruthy();
    expect(header()).toContain("Working");
    expect(header()).not.toContain("It was paused");
  });

  it("a pause refused while the server was starting is said until the run is read well, with no click", async () => {
    vi.useFakeTimers();
    let down = false;
    const v2 = {
      getRun: async () => { if (down) throw new ClientError(503, "unavailable", "The store is away.", true); return { ...at("working", false), kind: "workflow" } as Run; },
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      getTimeline: () => new Promise<TimelinePage>(() => {}),
      getRunGraph: async () => ({ ...escalated.body, run: { ...escalated.body.run, status: "working", paused: false, endedAt: null } }),
      pauseRun: async () => { down = true; throw Object.assign(new ClientError(503, "unavailable", "AgentRun is starting.", true), { details: { reason: "server_unavailable" } }); },
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const alerts = () => [...host.querySelectorAll('[role="alert"]')].map((a) => a.textContent).join(" ");
    await act(async () => { root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Review" })); });
    await pass(300);
    await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Pause")!.click(); });
    await pass(300);
    expect(alerts()).toContain("AgentRun is starting.");
    down = false;
    await pass(10_000);
    expect(alerts()).not.toContain("AgentRun is starting.");
  });
});

// A recording starts with its computer's first frames, during a tool round, and is finished a few seconds after the run's
// end: the page reads the run again on each tool result, and every few seconds while a recording is unfinished.
describe("LiveRun, a run's screen recordings", () => {
  const recording = (finished: boolean) => ({ path: "recordings/c1.mp4", computer: "c1", seconds: 12.5, bytes: 4096, finished });
  const step = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

  it("reads the run again while a recording is unfinished, until it is; then no more", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const v2 = {
      // Ended, its recording unfinished for the first three reads (its encoder still letting go), then finished.
      getRun: async () => ({ ...at("completed", false), recordings: [recording(++reads > 3)] }),
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      fileUrl: (id: string, path: string) => `/v2/runs/${id}/files/${path}`,
      getTimeline: async () => final("completed"),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Drive" })));
    for (let i = 0; i < 10; i++) await step(0);
    const first = reads;
    for (let i = 0; i < 6; i++) await step(3_000);
    expect(reads).toBeGreaterThan(first);
    expect(reads).toBeGreaterThanOrEqual(4);
    const done = reads;
    for (let i = 0; i < 6; i++) await step(3_000);
    expect(reads).toBe(done);
  });

  it("reads the run again on a tool result, so a recording that starts mid-run is listed", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const waiting: ((p: TimelinePage) => void)[] = [];
    const page = (rows: TimelinePage["rows"]) => ({ cost: null, run_id: "r1", status: "working", state: "working", rows, drop: [], reset: false, unchanged: false, final: false, has_more: false, next_after: rows.length }) as unknown as TimelinePage;
    const v2 = {
      getRun: async () => { reads++; return { ...at("working", false), recordings: [] }; },
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      getTimeline: () => new Promise<TimelinePage>((resolve) => { waiting.push(resolve); }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Drive" })));
    const hand = async (p: TimelinePage) => {
      for (let i = 0; i < 20 && !waiting.length; i++) await step(50);
      waiting.shift()!(p);
      for (let i = 0; i < 5; i++) await step(0);
    };
    await hand(page([]));
    const before = reads;
    await hand(page([{ id: "t1", seq: 1, kind: "tool_result", agent_label: null, summary: "Typed.", text: null, timestamp: "2026-10-30T06:00:04Z", created_at: "2026-10-30T06:00:04Z", tool_name: "computer_act", tool_use_id: "u1", tool_status: "ok", tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null }] as never));
    expect(reads).toBe(before + 1);
  });
});

describe("LiveRun, a read that failed while the run is shown", () => {
  const working = at("working", false);
  const away = () => new ClientError(503, "unavailable", "The store is away.", true);
  const row = (seq: number, summary: string): TimelinePage["rows"][number] => ({
    id: `e${seq}`, seq, kind: "tool_result", summary, text: null, timestamp: "2026-11-04T00:00:00Z", created_at: "2026-11-04T00:00:00Z",
    agent_label: null, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null,
  });
  const page = (rows: TimelinePage["rows"]): TimelinePage => ({ ...final("working"), state: "working", rows, next_after: rows.length, final: false });

  /** A working run on the page. `s` says how each read answers from then on; `turn` ends the timeline's open long poll
   *  with a page or a failure. */
  async function shown(actions: Record<string, unknown> = {}) {
    vi.useFakeTimers();
    const s = { run: null as Error | null, timeline: null as Error | null, rows: [row(1, "First step")], runReads: 0, follows: 0 };
    let settle: { give: (p: TimelinePage) => void; refuse: (e: Error) => void } | undefined;
    const v2 = {
      getRun: async () => { s.runReads++; if (s.run) throw s.run; return working; },
      listFiles: async () => ({ run_id: "r1", files: [], complete: true, truncated: false }),
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      getTimeline: (_id: string, { after, signal }: { after?: number; signal: AbortSignal }) => {
        if (after === undefined) { s.follows++; return s.timeline ? Promise.reject(s.timeline) : Promise.resolve(page(s.rows)); }
        return new Promise<TimelinePage>((give, refuse) => { settle = { give, refuse }; signal.addEventListener("abort", () => refuse(new Error("aborted")), { once: true }); });
      },
      ...actions,
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await act(async () => { root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Calc" })); });
    await pass(300);
    const alert = () => host.querySelector('[role="alert"]')?.textContent ?? null;
    expect(alert()).toBeNull();
    const turn = async (go: (t: NonNullable<typeof settle>) => void) => { await act(async () => { go(settle!); }); await pass(0); };
    const click = (label: string) => act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!.click(); });
    return { s, host, pass, alert, turn, click };
  }

  it("the run's read: its error shows, the run is read again by itself, and a good read takes the error away", async () => {
    const v = await shown();
    v.s.run = away();
    await v.turn((t) => t.give(page([row(1, "First step"), row(2, "Second step")])));
    expect(v.alert()).toContain("The store is away.");
    await v.pass(10_000);
    expect(v.alert(), "still away: still said").toContain("The store is away.");
    v.s.run = null;
    await v.pass(10_000);
    expect(v.alert()).toBeNull();
    const reads = v.s.runReads;
    await v.pass(30_000);
    expect(v.s.runReads, "a page that is well again reads no more than before").toBe(reads);
  });

  it("the timeline's read: a good read of the run leaves its error, and the timeline is followed again until its rows come", async () => {
    const v = await shown();
    v.s.timeline = away();
    const reads = v.s.runReads;
    await v.turn((t) => t.refuse(away()));
    expect(v.alert()).toContain("The store is away.");
    await v.pass(10_000);
    expect(v.s.runReads).toBeGreaterThan(reads);
    expect(v.alert(), "the run reads well, its timeline does not").toContain("The store is away.");
    v.s.timeline = null;
    v.s.rows = [row(1, "First step"), row(2, "Written meanwhile")];
    await v.pass(10_000);
    expect(v.alert()).toBeNull();
    expect(v.host.textContent).toContain("Written meanwhile");
  });

  it("waits as long as the server asks before it reads again", async () => {
    const v = await shown();
    v.s.timeline = null;
    const follows = v.s.follows;
    await v.turn((t) => t.refuse(Object.assign(away(), { retryAfterMs: 20_000 })));
    await v.pass(19_000);
    expect(v.s.follows).toBe(follows);
    await v.pass(2_000);
    expect(v.s.follows).toBe(follows + 1);
    expect(v.alert()).toBeNull();
  });

  it("an error the server calls final is not tried again", async () => {
    const v = await shown();
    const follows = v.s.follows;
    await v.turn((t) => t.refuse(new ClientError(403, "forbidden", "Not yours to read.", false)));
    await v.pass(30_000);
    expect(v.s.follows).toBe(follows);
    expect(v.alert()).toContain("Not yours to read.");
  });

  it("a final error on the run's read does not keep its timeline from being followed again", async () => {
    const v = await shown();
    v.s.run = new ClientError(403, "forbidden", "Not yours to read.", false);
    await v.turn((t) => t.give(page([row(1, "First step"), row(2, "Second step")])));
    await v.pass(300);
    expect(v.alert()).toContain("Not yours to read.");
    const follows = v.s.follows;
    await v.turn((t) => t.refuse(away()));
    await v.pass(4_000);
    expect(v.s.follows).toBe(follows + 1);
  });

  it("a refused act's error stays through good reads, until the person acts again", async () => {
    let refuse = true;
    const v = await shown({ cancel: async () => { if (refuse) throw new ClientError(409, "conflict", "It is ending already.", false); }, stop: async () => { if (refuse) throw new ClientError(409, "conflict", "It is ending already.", false); } });
    await v.click("Stop");
    await v.pass(10_000);
    await v.turn((t) => t.give(page([row(1, "First step"), row(2, "Second step")])));
    await v.pass(10_000);
    expect(v.alert()).toContain("It is ending already.");
    refuse = false;
    await v.click("Stop");
    await v.pass(300);
    expect(v.alert()).toBeNull();
  });

  const restarting = () => Object.assign(new ClientError(503, "unavailable", "AgentRun is starting.", true), { details: { reason: "server_unavailable" } });

  it("an act refused while the server was starting is said until a read of the run goes well, with no click", async () => {
    let stops = 0;
    const v = await shown({ stop: async () => { stops++; v.s.run = away(); throw restarting(); } });
    await v.click("Stop");
    await v.pass(300);
    expect(v.alert()).toContain("AgentRun is starting.");
    v.s.run = null;
    await v.pass(10_000);
    expect(v.alert()).toBeNull();
    expect(stops, "nothing is sent again").toBe(1);
  });

  it("a read begun before the refusal does not take its banner away", async () => {
    let answer: (() => void) | undefined;
    let hold = false, down = false;
    const v = await shown({
      getRun: () => {
        if (down) return Promise.reject(away());
        if (!hold) return Promise.resolve(working);
        hold = false;
        return new Promise<Run>((give) => { answer = () => give(working); });
      },
      stop: async () => { down = true; throw restarting(); },
    });
    hold = true;
    await v.turn((t) => t.give(page([row(1, "First step"), row(2, "Second step")])));
    await v.click("Stop");
    await act(async () => { answer!(); });
    await v.pass(300);
    expect(v.alert()).toContain("AgentRun is starting.");
    down = false;
    await v.pass(10_000);
    expect(v.alert()).toBeNull();
  });

  it("a 503 that names no restart stays through good reads", async () => {
    const v = await shown({ stop: async () => { throw away(); } });
    await v.click("Stop");
    await v.pass(10_000);
    await v.turn((t) => t.give(page([row(1, "First step"), row(2, "Second step")])));
    await v.pass(10_000);
    expect(v.alert()).toContain("The store is away.");
  });
});
