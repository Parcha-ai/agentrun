import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { turnPause } from "@/fixtures/turnPause";
import { RunDetail } from "@/components/RunDetail";
import { Timeline } from "@/components/Timeline";
import { messageFeatures, runFixture } from "@/fixtures";
import { rowFailed, rowPaused } from "@/lib/timeline";
import type { TimelineRow } from "@/lib/v2";

// A request the run's spend cap couldn't cover is not sent, and the run pauses (budget). The server marks the pause with
// a row of its own: kind "phase", origin "server", id "<refusal row id>:note", `paused: true`, summary and text "Paused at
// the run's cap". The same row, under the same id, is served while paused, after a raise, on a re-read and after a
// restart. While paused a waiting row follows it ("Waiting for you to raise the cap", no `paused`); after a raise that
// row is gone and the pause row stays. The console reads it as any server row (AgentRun, the served summary, muted) with
// a pause icon, and nothing red. A request that failed at the cap is kind "error" with no `paused`: an error, in red.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

// The banner's sentence (serve's cap refusal, pending.said), verbatim: the row never repeats it.
const WORDS = "Not sent: the next step needs at least $0.11, and this run's cap is $0.05. Raise the cap to at least $0.11 to continue.";
const WAITING = "Waiting for you to raise the cap";
const row = (over: Partial<TimelineRow> & Record<string, unknown>): TimelineRow => ({ id: "e1", seq: 2, kind: "error", summary: WORDS, text: null, timestamp: "2026-11-05T17:09:00Z", tool_name: null, ...over } as TimelineRow);
/** The pause row, as served. */
const PAUSED_SAYS = "Paused at the run's cap";
const pausedRow = (over: Record<string, unknown> = {}): TimelineRow => row({ id: "e1:note", seq: 2, kind: "phase", origin: "server", paused: true, summary: PAUSED_SAYS, text: PAUSED_SAYS, ...over });
const waitingRow = (): TimelineRow => row({ id: "e1:paused", seq: 3, kind: "waiting", summary: WAITING, text: WAITING });
const red = (el: Element) => [el, ...el.querySelectorAll("*")].some((e) => /\b(text|border|bg)-destructive/.test(e.getAttribute("class") ?? ""));

// The waiting row's chip says what the run waits on, from the run's own pending.kind (rows carry no kind of their own:
// serve's TimelineRow has none), as the run header's status chip does: a cap pause "Paused at cap", an approval
// "Approval required", anything else "Input required". Only the run's current wait, its newest waiting row.
describe("the waiting row's chip, by what the run waits on", () => {
  const waiting = (id: string, seq: number, summary: string): TimelineRow => row({ id, seq, kind: "waiting", summary });
  const chips = (rows: TimelineRow[], waitingOn?: string) => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(Timeline, { rows, live: false, ...(waitingOn ? { waitingOn } : {}) } as never)));
    return [...host.querySelectorAll("li")].map((li) => (li.textContent ?? "").match(/Paused at cap|Approval required|Input required/)?.[0] ?? null);
  };
  it("a cap pause reads Paused at cap, on the waiting row after the server's pause row", () => {
    expect(chips([pausedRow(), waiting("e1:paused", 3, WAITING)], "budget")).toEqual([null, "Paused at cap"]);
  });
  it("while the pages still arrive, an answered question before the pause row is loaded keeps its own chip", () => {
    // The run is paused at its cap (pending budget), but the page holding the pause row and its waiting row hasn't come
    // yet: the newest waiting row so far is an earlier question, answered, never the cap's.
    expect(chips([waiting("w0", 1, "Asked you: which?")], "budget")).toEqual(["Input required"]);
    // Once they come, the cap's waiting row reads Paused at cap and the question keeps its own.
    expect(chips([waiting("w0", 1, "Asked you: which?"), pausedRow(), waiting("e1:paused", 3, WAITING)], "budget")).toEqual(["Input required", null, "Paused at cap"]);
  });
  it("an approval relabels no waiting row: its own row carries Approval required, and an answered question keeps its chip", () => {
    // An approval waits on a tool_approval_requested row (its own chip), never a `waiting` one: a question asked and
    // answered before it is history, not the approval.
    const approvalRow = row({ id: "a1", seq: 4, kind: "tool_approval_requested", summary: "Waiting for your approval: web_fetch", tool_name: "web_fetch" } as never);
    expect(chips([waiting("w0", 3, "Asked you: which?"), approvalRow], "approval")).toEqual(["Input required", "Approval required"]);
  });
  it("a question, or a run not waiting now, reads Input required, and an earlier wait keeps its own", () => {
    expect(chips([waiting("w1", 3, "Asked you: which?")], "question")).toEqual(["Input required"]);
    expect(chips([waiting("w0", 1, "Asked you: which?"), pausedRow(), waiting("e1:paused", 3, WAITING)], "budget")).toEqual(["Input required", null, "Paused at cap"]);
    expect(chips([waiting("w1", 3, WAITING)])).toEqual(["Input required"]);
  });
});

describe("the run page tells the timeline what the run waits for", () => {
  // RunDetail and the fixtures load with the file, never inside the test: a dynamic import here ran the whole run page's
  // module graph against the test's own timeout, which a loaded suite run could exceed.
  it.each([
    ["turn", "Paused at what this turn may cost", "Waiting for your message", "Input required"],
    ["run", PAUSED_SAYS, WAITING, "Paused at cap"],
  ] as const)("labels the waiting row at the %s limit", (limit, pause, waiting, chip) => {
    const f = runFixture("run.input_required.waiting.1");
    const pending = limit === "turn" ? turnPause : { kind: "budget" as const, limit, cap_usd: 0.05, said: WORDS, at: turnPause.at };
    const run = { ...f.run, pending };
    const base = { timestamp: pending.at, created_at: pending.at, conversation_id: 1, seq: 2 };
    const rows = [
      row({ ...base, id: "1:2:note", kind: "phase", origin: "server", paused: true, summary: pause, text: null }),
      row({ ...base, id: "1:2:waiting", kind: "waiting", summary: waiting, text: waiting }),
    ];
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(RunDetail, { run, agentName: "capped", messages: messageFeatures, harnessSteers: true, rows, files: [], actions: {}, tab: "timeline" })));
    const items = [...host.querySelectorAll("ol > li")];
    expect(items[0].textContent).toContain(pause);
    expect(items[1].textContent).toContain(waiting);
    expect(items[1].textContent).toContain(chip);
    expect(items[1].textContent).not.toContain(chip === "Input required" ? "Paused at cap" : "Input required");
  });
});

describe("the timeline, the pause row the server writes for a request the spend cap held back", () => {
  const draws = (rows: TimelineRow[], live = false) => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(Timeline, { rows, live })));
    return [...host.querySelectorAll("ol > li")] as HTMLElement[];
  };
  const warning = (el: Element) => [el, ...el.querySelectorAll("*")].some((e) => /\b(text|border|bg)-warning/.test(e.getAttribute("class") ?? ""));
  /** The row's title line: the served summary, as the timeline shows a row's words. */
  const titleOf = (li: Element) => [...li.querySelectorAll("span.block")].find((e) => /\btext-prose\b/.test(e.getAttribute("class") ?? ""));

  it("reads as a server row: AgentRun, the served summary as its title, muted, with a pause icon, no warning border and nothing red", () => {
    const [li] = draws([pausedRow()]);
    expect(li.textContent).toContain("AgentRun");
    expect(titleOf(li)?.textContent).toBe(PAUSED_SAYS);
    expect(titleOf(li)?.className).toContain("text-muted-foreground");
    expect(li.querySelector(".lucide-circle-pause")).not.toBeNull();
    expect(warning(li)).toBe(false);
    expect(red(li)).toBe(false);
    expect(li.textContent).not.toMatch(/Error/);
    // The console adds no words of its own: not the old "Paused at its spend cap", not the banner's sentence.
    expect(li.textContent).not.toContain("Paused at its spend cap");
    expect(li.textContent).not.toContain(WORDS);
  });

  it("is no failure to the rest of the page (a failure's count, its repeats); it is the pause", () => {
    expect(rowFailed(pausedRow())).toBe(false);
    expect(rowPaused(pausedRow())).toBe(true);
    expect(rowPaused(row({ kind: "phase", origin: "server", id: "x:note", summary: "Spent $0.01 so far" }))).toBe(false);
  });

  it("while paused, the waiting row follows it and carries the cap's chip", () => {
    const lis = draws([pausedRow(), waitingRow()]);
    expect(lis).toHaveLength(2);
    expect(lis[1].textContent).toContain(WAITING);
  });

  it("after a raise: the same row, the same look, and no waiting row; the server's raise message follows it as AgentRun's", () => {
    // As served: the person's message, the pause row, then the server's own message for the raise (origin "server").
    const asked = row({ id: "u1", seq: 1, kind: "user_message", summary: "Write one.", text: "Write one." });
    const RAISED = "The cap was raised to $2; continue the task.";
    const raised = row({ id: "u2", seq: 3, kind: "user_message", origin: "server", summary: RAISED, text: RAISED });
    const lis = draws([asked, pausedRow(), raised], true);
    expect(lis).toHaveLength(3);
    expect(lis[0].textContent).toContain("You");
    expect(lis[1].textContent).toContain(PAUSED_SAYS);
    expect(lis[1].querySelector(".lucide-circle-pause")).not.toBeNull();
    expect(warning(lis[1])).toBe(false);
    expect(red(lis[1])).toBe(false);
    // The raise's message is the server's: AgentRun, not You, muted.
    expect(lis[2].textContent).toContain("AgentRun");
    expect(lis[2].textContent).not.toContain("You");
    expect(titleOf(lis[2])?.textContent).toBe(RAISED);
    expect(titleOf(lis[2])?.className).toContain("text-muted-foreground");
    expect(lis.some((li) => (li.textContent ?? "").includes("Waiting for you"))).toBe(false);
    expect(lis.some((li) => (li.textContent ?? "").includes("Paused at cap"))).toBe(false);
  });

  it("says its words once: no chevron and no expand, since its text is its title", async () => {
    const [li] = draws([pausedRow()]);
    expect(li.querySelector(".lucide-chevron-right")).toBeNull();
    const button = li.querySelector("button")!;
    expect(button.disabled).toBe(true);
    await act(async () => { button.click(); });
    expect(li.querySelector("pre")).toBeNull();
    expect((li.textContent ?? "").split(PAUSED_SAYS).length - 1).toBe(1);
  });

  it("a server phase row whose text says more than its title still opens it", async () => {
    const more = row({ id: "p1:note", kind: "phase", origin: "server", summary: "Spent $0.01 so far", text: "Spent $0.01 so far: 2 model requests, 1 paid tool call." });
    const [li] = draws([more]);
    expect(li.querySelector(".lucide-chevron-right")).not.toBeNull();
    await act(async () => { li.querySelector("button")!.click(); });
    expect(li.querySelector("pre")?.textContent).toBe("Spent $0.01 so far: 2 model requests, 1 paid tool call.");
  });

  it("a request that failed at the cap (kind error, no paused) is an error, in red, with no pause icon", () => {
    const failedAtCap = row({ summary: "Not sent: the next step needs at least $0.11, and this run's cap is $0.05." });
    const [li] = draws([failedAtCap]);
    expect(li.textContent).toMatch(/Error/);
    expect(red(li)).toBe(true);
    expect(li.querySelector(".lucide-circle-pause")).toBeNull();
    expect(rowFailed(failedAtCap)).toBe(true);
    expect(rowPaused(failedAtCap)).toBe(false);
  });

  it("an error the server doesn't mark paused is still an error, in red", () => {
    const [li] = draws([row({ summary: "Model request failed: 529 overloaded" })]);
    expect(li.textContent).toMatch(/Error/);
    expect(red(li)).toBe(true);
  });
});
