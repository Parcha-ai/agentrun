import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messageFeatures } from "@/fixtures";
import { madeClient, madeRow, madeRun } from "@/lib/team.fixture";
import type { Run } from "@/lib/v2";
import { NeedsYouStrip } from "./NeedsYouStrip";
import { RaceLane } from "./Race";
import { RunDetail } from "./RunDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, clock: number, resized: (el: Element) => void, tall: number, scrolled: number, pushed: number, inside: number;
const onApprove = vi.fn(async (..._: unknown[]) => null);
const asks = (run: string, id = `${run}-1`) => madeRun(run, { status: "input_required", state: "waiting", pending: { kind: "approval", id, tool: "email_send", args_preview: "{}", requested_at: "2026-11-18T10:39:00Z" } } as Partial<Run>);
const show = (...asking: Run[]) => act(async () => root.render(<NeedsYouStrip asking={asking} failed={[]} live={[]} agentName={(id) => id} onAnswer={async () => null} onApprove={onApprove} onRunAgain={async () => ({ started: [], problem: null })} onStop={async () => null} />));
const allow = (run: string) => [...document.querySelectorAll(`[data-run="${run}"] button`)].find((b) => b.textContent === "Allow once")!;
const down = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
const click = (el: Element, detail = 1) => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail })); });
const tap = async (el: Element) => { await down(el); await click(el); };
const allowed = () => onApprove.mock.calls.map((c) => c.slice(0, 3));

beforeEach(async () => {
  clock = 10_000; tall = 200; scrolled = pushed = inside = 0; onApprove.mockClear();
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  // Cards one under another, the first `tall`, the others 200 high, each with its buttons `inside` below its corner.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const at = Math.max(0, [...document.querySelectorAll("[data-still]")].indexOf(this.closest("[data-still]")!));
    return new DOMRect(0, (at ? tall + (at - 1) * 200 : 0) + pushed + (this.dataset.still ? 0 : inside) - scrolled, 300, at ? 200 : tall);
  });
  vi.stubGlobal("ResizeObserver", class { seen = new Set<Element>(); constructor(read: () => void) { resized = (el) => { if (this.seen.has(el)) read(); }; } observe(el: Element) { this.seen.add(el); } unobserve() {} disconnect() {} });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await show(asks("one"), asks("two"), asks("three"));
  clock += 600;
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("a press on a card that just moved", () => {
  it("answers nothing 100 ms after the card above went, and the card under the finger once after 600 ms", async () => {
    await show(asks("two"), asks("three"));
    clock += 100;
    await tap(allow("two"));
    expect(allowed()).toEqual([]);
    clock += 500;
    await tap(allow("two"));
    expect(allowed()).toEqual([["two", "two-1", "allow"]]);
  });
  it("answers nothing where the finger went down before the move, however late it is let go", async () => {
    await down(allow("one"));
    await show(asks("two"), asks("three"));
    clock += 600;
    await click(allow("two"));
    expect(allowed()).toEqual([]);
    await tap(allow("two"));
    expect(allowed()).toEqual([["two", "two-1", "allow"]]);
  });
  it("does not allow a run's next call with the second press of a double one", async () => {
    await tap(allow("one"));
    await show(asks("one", "one-2"), asks("two"), asks("three"));
    clock += 100;
    await tap(allow("one"));
    expect(allowed()).toEqual([["one", "one-1", "allow"]]);
  });
  it("holds a card that was pushed down by one that grew, and not the one that grew", async () => {
    tall = 260;
    act(() => resized(document.querySelector('[data-run="one"]')!));
    await tap(allow("two"));
    expect(allowed()).toEqual([]);
    await tap(allow("one"));
    expect(allowed()).toEqual([["one", "one-1", "allow"]]);
  });
  it("holds an answer that moved inside its card, whose corner stayed", async () => {
    inside = 28;
    act(() => resized(document.querySelector('[data-run="one"]')!));
    await tap(allow("one"));
    expect(allowed()).toEqual([]);
    clock += 499;
    await tap(allow("one"));
    expect(allowed()).toEqual([]);
    clock += 1;
    await tap(allow("one"));
    expect(allowed()).toEqual([["one", "one-1", "allow"]]);
  });
  it("lets a press through on a card that only grew below its buttons", async () => {
    tall = 300;
    act(() => resized(document.querySelector('[data-run="one"]')!));
    await tap(allow("one"));
    expect(allowed()).toEqual([["one", "one-1", "allow"]]);
  });
  it("holds the cards that something above the list pushed down", async () => {
    pushed = 120;
    act(() => resized(document.querySelector("section")!.parentElement!));
    await tap(allow("one"));
    expect(allowed()).toEqual([]);
    clock += 600;
    await tap(allow("one"));
    expect(allowed()).toEqual([["one", "one-1", "allow"]]);
  });
  it("does not run a second failed run again that joined the one it was aimed at", async () => {
    const again = vi.fn(async (_: readonly Run[]) => ({ started: [], problem: null }));
    const failed = (run: string) => madeRun(run, { status: "failed", ended_at: "2026-11-18T10:39:00Z", error: { code: "run_failed", message: "The provider is busy.", retryable: false } } as Partial<Run>);
    const list = (...runs: Run[]) => act(async () => root.render(<NeedsYouStrip asking={[]} failed={runs} live={[]} agentName={(id) => id} onAnswer={async () => null} onRunAgain={again} onStop={async () => null} />));
    const button = () => [...document.querySelectorAll("button")].find((b) => b.textContent?.endsWith("again"))!;
    await list(failed("one"));
    clock += 600;
    await list(failed("one"), failed("two"));
    clock += 100;
    await tap(button());
    expect(again).not.toHaveBeenCalled();
    clock += 500;
    await tap(button());
    expect(again.mock.calls.map(([runs]) => runs.map((r) => r.run_id).sort())).toEqual([["one", "two"]]);
  });
  it("is not for the first card that comes to a page where nothing waited", async () => {
    await show();
    await show(asks("one"));
    clock += 100;
    await tap(allow("one"));
    expect(allowed()).toEqual([]);
    clock += 500;
    await tap(allow("one"));
    expect(allowed()).toEqual([["one", "one-1", "allow"]]);
  });
  it("takes a press where nothing moved: on a card above the one that went, after the person scrolled, and by keyboard", async () => {
    await show(asks("one"), asks("three"));
    await tap(allow("one"));
    scrolled = document.documentElement.scrollTop = 90;
    clock += 600;
    act(() => resized(document.querySelector("section")!));
    await tap(allow("three"));
    document.documentElement.scrollTop = 0; scrolled = 0;
    await show(asks("four"), asks("one"));
    await click(allow("four"), 0);
    expect(allowed().map(([run]) => run)).toEqual(["one", "three", "four"]);
  });
  it("raises no cap with a form that came under the finger once the approval had gone", async () => {
    const onRaiseCap = vi.fn(async (..._: unknown[]) => ({}));
    const open = (run: Run) => act(async () => root.render(<RunDetail run={run} rows={[]} files={[]} agentName="Coder" messages={messageFeatures} harnessSteers actions={{ onRaiseCap } as never} onApprove={onApprove as never} tab="timeline" />));
    await open(asks("one"));
    clock += 600;
    await open(madeRun("one", { status: "input_required", state: "waiting", pending: { kind: "budget", reason: "Its spend cap is reached.", at: "2026-11-18T10:40:00Z", cap_usd: 1, suggested_cap_usd: 2 } } as unknown as Partial<Run>));
    const raise = [...document.querySelectorAll("button")].find((b) => b.textContent === "Raise the cap and continue")!;
    clock += 100;
    await tap(raise);
    expect(onRaiseCap).not.toHaveBeenCalled();
    clock += 500;
    await tap(raise);
    expect(onRaiseCap.mock.calls).toEqual([[2]]);
  });
  it("in a race's lane is not for the agent's next call", async () => {
    let call = 1;
    const answerApproval = vi.fn(async (..._: unknown[]) => { call = 2; });
    const getTimeline = async () => ({ run_id: "one", status: "input_required", state: "waiting", rows: [madeRow("tool_approval_requested", `Waiting for call ${call}`)], drop: [], reset: true, unchanged: false, final: false, has_more: false, next_after: call });
    const v2 = madeClient(asks("one"), [], {}, { getRun: async () => asks("one", `one-${call}`), getTimeline, answerApproval });
    await act(async () => root.render(<RaceLane v2={v2} first={asks("one")} now={0} />));
    const button = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Allow once");
    // The lane may have come to an open race, into another's place.
    clock += 100;
    await tap(button()!);
    expect(answerApproval).not.toHaveBeenCalled();
    clock += 500;
    await tap(button()!);
    for (let i = 0; i < 100 && !button(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    clock += 100;
    await tap(button()!);
    expect(answerApproval.mock.calls.map((c) => c[1])).toEqual(["one-1"]);
    clock += 500;
    await tap(button()!);
    expect(answerApproval.mock.calls.map((c) => c[1])).toEqual(["one-1", "one-2"]);
  });
  it("on a run's own page, too, is not for the call that comes into the place of the answered one", async () => {
    const answered = vi.fn(async (..._: unknown[]) => null);
    const open = (id: string) => act(async () => root.render(<RunDetail run={asks("one", id)} rows={[]} files={[]} agentName="Coder" messages={messageFeatures} harnessSteers actions={{}} onApprove={answered} tab="timeline" />));
    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await open("one-1");
    // The second press of a double one that opened the page is not for what it shows.
    clock += 100;
    await tap([...document.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!);
    expect(answered).not.toHaveBeenCalled();
    clock += 500;
    const button = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!;
    await tap(button());
    await open("one-2");
    clock += 100;
    await tap(button());
    expect(answered.mock.calls.map((c) => c[0])).toEqual(["one-1"]);
    clock += 500;
    await tap(button());
    expect(answered.mock.calls.map((c) => c[0])).toEqual(["one-1", "one-2"]);
  });
});
