import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveRun } from "./LiveRun";
import { RunHeader } from "./RunHeader";
import { RunsList } from "./RunsList";
import { ClientError } from "@/lib/client";
import { when } from "@/lib/format";
import type { Run, TimelinePage } from "@/lib/v2";
import type { Wake } from "@/lib/wake";
import wakesHost from "../../../../packages/serve/src/run-wakes-host.ts?raw";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; vi.useRealTimers(); });

const AT = "2036-11-18T06:02:03Z";
const WAKE: Wake = { trigger_id: "t1", why: "Check that the old link is refused", at: AT };
const MISSED = "2026-11-18T06:02:03Z";
const base: Run = {
  sha: null, updated_at: "2026-11-18T00:00:00Z", poll_after_ms: 0, place: { mode: "runner" }, learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
  run_id: "r1", agent_id: "fixer", agent_version: 2, revision: "rv2", kind: "agentic", status: "completed", state: "idle", title: "Sign-in links never die",
  created_at: "2026-11-18T06:00:00Z", ended_at: "2026-11-18T06:00:03Z", result: null, error: null, cost: { usd: 0.002, basis: "estimate", charge_state: null, cap_usd: null }, archived_at: null,
};
type Sleeper = Run & { wake?: Wake | null };
const run = (more: Partial<Sleeper> = {}): Sleeper => ({ ...base, ...more });
const words = (html: string) => { const div = document.createElement("div"); div.innerHTML = html; return div.textContent ?? ""; };
const header = (r: Run) => words(renderToStaticMarkup(createElement(RunHeader, { run: r, agentName: "Fixer" })));
const list = (r: Run) => words(renderToStaticMarkup(createElement(RunsList, { runs: [r], agentName: () => "Fixer", onOpen: () => {} })));
const REVIEW = { kind: "needs_evidence", node: "n1", reason: "The bill has no date." } as unknown as Run["review"];

describe.each([["the run page", header], ["the runs list", list]])("where %s says a run's state", (_name, shown) => {
  it("a completed run that will wake rests, until when and why", () => {
    const text = shown(run({ wake: WAKE }));
    expect(text).toContain("Resting");
    expect(text).toContain(`Wakes ${when(AT)}: Check that the old link is refused`);
  });
  it("one whose turn broke off or failed, and that a wake opens again, rests: what went wrong and when it goes on", () => {
    for (const [over, wrong] of [
      [{ status: "input_required", pending: { kind: "stopped", broke_off: true, message: "The model stopped answering." } }, "Its last turn broke off: The model stopped answering."],
      [{ status: "failed", error: { code: "harness_error", message: "The model refused the key." } }, "Its last turn failed: The model refused the key."],
    ] as unknown as [Partial<Sleeper>, string][]) {
      const text = shown(run({ ...over, wake: WAKE }));
      expect(text).toContain("Resting");
      expect(text).not.toContain("Needs you");
      expect(text).toContain(wrong);
      expect(text.split(`Wakes ${when(AT)}`)).toHaveLength(2);
      const stays = shown(run({ ...over, wake: undefined }));
      expect(stays).toContain("Needs you");
      expect(stays).not.toContain("Resting");
    }
  });
  it("one that waits for its pull request names no time", () => {
    expect(shown(run({ wake: { ...WAKE, at: null } }))).toContain("Wakes when something happens: Check that the old link is refused");
  });
  it("one that waits for its pull request says which one", () => {
    expect(shown(run({ wake: { ...WAKE, at: null, pull_requests: [{ repository: "acme/shop", number: 12 }] } }))).toContain("Wakes when PR #12 of acme/shop changes: Check that the old link is refused");
  });
  it("one that waits for a pull request and a time says both", () => {
    expect(shown(run({ wake: { ...WAKE, pull_requests: [{ repository: "acme/shop", number: 12 }] } }))).toContain(`Wakes ${when(AT)}, or when PR #12 of acme/shop changes: Check that the old link is refused`);
  });
  it("one that waits for two pull requests names both", () => {
    expect(shown(run({ wake: { ...WAKE, at: null, pull_requests: [{ repository: "acme/shop", number: 12 }, { repository: "acme/docs", number: 7 }] } }))).toContain("Wakes when PR #12 of acme/shop or PR #7 of acme/docs changes: Check");
  });
  it("one that wakes now names no pull request", () => {
    const text = shown(run({ wake: { ...WAKE, at: new Date(Date.now() - 30_000).toISOString(), pull_requests: [{ repository: "acme/shop", number: 12 }] } }));
    expect(text).toContain("Waking now: Check that the old link is refused");
    expect(text).not.toContain("PR #12");
  });
  it("one whose time is long past says when it was due and that it isn't woken yet", () => {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const text = shown(run({ wake: { ...WAKE, at } }));
    expect(text).toContain(`Was due ${when(at)}, not woken yet: Check that the old link is refused`);
    expect(text).not.toContain("Waking now");
    expect(text).not.toContain("Wakes ");
  });
  it("once its time has come it says that it wakes now, never a time that is past", () => {
    const text = shown(run({ wake: { ...WAKE, at: new Date(Date.now() - 30_000).toISOString() } }));
    expect(text).toContain("Waking now: Check that the old link is refused");
    expect(text).not.toContain("Wakes ");
  });
  it("a run that needs a person says that, not that it rests", () => {
    const text = shown(run({ wake: WAKE, review: REVIEW }));
    expect(text).toContain("Needs you");
    expect(text).not.toContain("Resting");
    expect(text).not.toContain("Wakes ");
  });
  it.each([["no wake", { wake: null }, "Resting"], ["a server that knows no wakes", {}, "Resting"], ["at work", { wake: WAKE, status: "working", state: "working", ended_at: null }, "Working"], ["cancelled", { wake: WAKE, status: "cancelled" }, "Resting"]] as const)("%s: as before", (_case, more, label) => {
    const text = shown(run(more as Partial<Sleeper>));
    expect(text).toContain(label);
    expect(text).not.toContain(WAKE.why);
    expect(text).not.toContain("Wakes ");
  });

  it("a wake that came to nothing is told, with when and why", () => {
    const text = shown(run({ wake_missed: { at: MISSED, reason: "The run failed: no wake goes on with it." } }));
    expect(text).toContain("Needs you");
    expect(text).not.toContain("Resting");
    expect(text).toContain(`It couldn't be woken at ${when(MISSED)}. Write to it to go on. The run failed: no wake goes on with it.`);
  });
  it("knows the server's own sentence for a wake nobody can speak for", () => {
    const reason = /WAKE_MAYBE_MISSED = "([^"]+)"/.exec(wakesHost)?.[1];
    expect(reason).toBeTruthy();
    expect(shown(run({ wake_missed: { at: MISSED, reason: reason! } }))).toContain("It may not have been woken at");
  });
  it("one that nobody can speak for is never said not to have run", () => {
    const text = shown(run({ wake_missed: { at: MISSED, reason: "Nobody can say whether the run heard this: the wake may have been missed." } }));
    expect(text).toContain(`It may not have been woken at ${when(MISSED)}. Write to it to go on. Nobody can say whether the run heard this: the wake may have been missed.`);
    expect(text).not.toContain("couldn't be woken");
  });
  it.each(["wakes_off", "http_409", "cap_spent"])("a refusal's bare code (%s) is never shown", (reason) => {
    const text = shown(run({ wake_missed: { at: MISSED, reason } }));
    expect(text).toContain(`It couldn't be woken at ${when(MISSED)}. Write to it to go on.`);
    expect(text).not.toContain(reason);
  });
  it("one that missed a wake and has another to come says both", () => {
    const text = shown(run({ wake: WAKE, wake_missed: { at: MISSED, reason: "wakes_off" } }));
    expect(text).toContain("Resting");
    expect(text).toContain(`Wakes ${when(AT)}`);
    expect(text).toContain(`It couldn't be woken at ${when(MISSED)}.`);
  });
  it("one that missed a wake says nothing more of another whose time is past too", () => {
    const text = shown(run({ wake: { ...WAKE, at: MISSED }, wake_missed: { at: MISSED, reason: "wakes_off" } }));
    expect(text).toContain("Resting");
    expect(text.split("couldn't be woken at")).toHaveLength(2);
    expect(text).not.toContain(WAKE.why);
  });
  it("a run at work again says nothing of a wake it missed", () => {
    expect(shown(run({ wake_missed: { at: MISSED, reason: "wakes_off" }, status: "working", state: "working", ended_at: null }))).not.toContain("woken at");
  });
});

it("the run page links the pull request a run waits for, in a new tab; the list, whose row opens the run, does not", () => {
  const waits = run({ wake: { ...WAKE, at: null, pull_requests: [{ repository: "acme/shop", number: 12 }] } });
  const links = (html: string) => { const div = document.createElement("div"); div.innerHTML = html; return [...div.querySelectorAll('a[href^="https://github.com/"]')].map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")]); };
  expect(links(renderToStaticMarkup(createElement(RunHeader, { run: waits, agentName: "Fixer" })))).toEqual([["PR #12 of acme/shop", "https://github.com/acme/shop/pull/12", "_blank", "noopener noreferrer"]]);
  expect(links(renderToStaticMarkup(createElement(RunsList, { runs: [waits], agentName: () => "Fixer", onOpen: () => {} })))).toEqual([]);
});

// The run page knows how the run's computer stands; the list's rows don't.
it.each([["the run page", header, "Waits for a free place."], ["the runs list", list, "It hasn't begun yet."]])("%s says that a run was cancelled, or hasn't begun, beside its word", (_name, shown, begins) => {
  expect(shown(run({ status: "cancelled" }))).toContain("It was cancelled.");
  expect(shown(run({ status: "queued", state: "working", ended_at: null })).replaceAll("&#x27;", "'")).toContain(begins);
});

it.each([["the run page", header], ["the runs list", list]])("%s says how a run goes on whose wake didn't run", (_name, shown) => {
  expect(shown(run({ wake_missed: { at: MISSED, reason: "wakes_off" } }))).toContain(`It couldn't be woken at ${when(MISSED)}. Write to it to go on.`);
  expect(shown(run({ wake: WAKE, wake_missed: { at: MISSED, reason: "wakes_off" } }))).not.toContain("Write to it");
});

it("the header of a completed lead names once whose news its missed wake held", () => {
  const text = header(run({ wake_missed: { at: MISSED, reason: "wakes_off", workers: ["ada"] } }));
  expect(text).toContain(`It couldn't be woken at ${when(MISSED)} with news of ada. Write to it to go on.`);
  expect(text.split("ada")).toHaveLength(2);
});

it("a run whose agent was archived says that its wake is off, and offers no message: it takes none", () => {
  const text = header(run({ archived_at: MISSED, wake_missed: { at: AT, reason: "Its agent was archived, so this wake was turned off." } }));
  expect(text).toContain(`It couldn't be woken at ${when(AT)}. Its agent was archived, so this wake was turned off.`);
  expect(text).toContain("Resting");
  expect(text).not.toContain("Write to it");
});

describe("a sleeping run's page", () => {
  const files = { run_id: "r1", files: [], complete: true, truncated: false };
  const page = (r: Run, text: string | null): TimelinePage => ({
    cost: r.cost, run_id: "r1", status: r.status, state: r.state, drop: [], reset: true, unchanged: false, final: r.status === "completed", has_more: false, next_after: 1,
    rows: text === null ? [] : [{ id: "e1", seq: 1, kind: "assistant_message", summary: text, text, timestamp: AT, created_at: AT, agent_label: null, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null }],
  } as unknown as TimelinePage);

  async function open(first: Sleeper, more: Record<string, unknown> = {}) {
    vi.useFakeTimers();
    const held = { run: first, said: null as string | null, reads: 0, follows: 0 };
    const v2 = {
      getRun: async () => { held.reads++; return held.run; },
      listFiles: async () => files,
      listRevisions: async () => ({ revisions: [], next_cursor: null }),
      getTimeline: async (_id: string, { after }: { after?: number }) => { if (after === undefined) held.follows++; return page(held.run, held.said); },
      runUsage: async () => ({ lines: [] }),
      ...more,
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { root!.render(createElement(LiveRun, { v2: v2 as never, runId: "r1", caps: null, agentName: () => "Fixer" })); });
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const press = (label: string) => act(async () => {
      const button = [...document.body.querySelectorAll("button")].filter((b) => b.textContent?.trim() === label).at(-1);
      expect(button, label).toBeDefined();
      button!.click();
      await vi.advanceTimersByTimeAsync(50);
    });
    await pass(300);
    return { held, host, pass, press };
  }

  it("shows the wake's turn by itself, with nobody at the page", async () => {
    const t = await open(run({ wake: WAKE }));
    expect(t.host.textContent).toContain(`Wakes ${when(AT)}: ${WAKE.why}`);
    t.held.run = run({ status: "working", state: "working", ended_at: null });
    await t.pass(10_000);
    expect(t.host.textContent).toContain("Working");
    expect(t.host.textContent).not.toContain(WAKE.why);
    expect(t.held.follows).toBeGreaterThan(1);
  });
  it("shows a turn that began and ended between two reads", async () => {
    const t = await open(run({ wake: WAKE }));
    t.held.said = "The old link is refused.";
    t.held.run = run({ ended_at: "2026-11-18T06:02:09Z" });
    await t.pass(10_000);
    expect(t.host.textContent).toContain("Resting");
    expect(t.held.follows).toBe(2);
    const reads = t.held.reads;
    await t.pass(60_000);
    expect(t.held.reads, "an ended run is read no more").toBe(reads);
  });
  it("a completed run with no wake is not read again", async () => {
    const t = await open(run());
    const reads = t.held.reads;
    await t.pass(60_000);
    expect(t.held.reads).toBe(reads);
  });
  it("a person removes the wake, once it asked", async () => {
    const deleteTrigger = vi.fn(async () => { t.held.run = run(); return { deleted: true }; });
    const t = await open(run({ wake: WAKE }), { deleteTrigger });
    await t.press("Remove wake");
    expect(deleteTrigger).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Remove this wake?");
    await t.press("Remove");
    expect(deleteTrigger).toHaveBeenCalledExactlyOnceWith("t1");
    expect(t.host.textContent).toContain("Resting");
    expect(t.host.textContent).not.toContain(WAKE.why);
  });
  it("a wake that is gone already is no error; one that could not be removed says so and stays", async () => {
    let answer = new ClientError(404, "not_found", "No such trigger.");
    const t = await open(run({ wake: WAKE }), { deleteTrigger: async () => { if (answer.status === 404) t.held.run = run(); throw answer; } });
    answer = new ClientError(403, "forbidden", "Only an editor may remove it.");
    await t.press("Remove wake"); await t.press("Remove");
    expect(t.host.textContent).toContain("Only an editor may remove it.");
    expect(t.host.textContent).toContain(`Wakes ${when(AT)}: ${WAKE.why}`);
    answer = new ClientError(404, "not_found", "No such trigger.");
    await t.press("Remove wake"); await t.press("Remove");
    expect(t.host.textContent).toContain("Resting");
    expect(t.host.textContent).not.toContain("No such trigger.");
    expect(t.host.textContent).not.toContain("Only an editor may remove it.");
  });
});
