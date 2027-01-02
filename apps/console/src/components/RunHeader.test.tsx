import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { RunHeader } from "./RunHeader";
import type { Cost, Run } from "@/lib/v2";

// The run page's cost says "est." and carries the estimate disclaimer for the same reason: its basis.
const runWith = (c: Cost): Run => ({ sha: null, updated_at: "2026-11-04T00:00:00Z", poll_after_ms: 0, place: { mode: "runner" }, learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
  run_id: "r1", agent_id: "calc", agent_version: 1, revision: "rv1", kind: "agentic", status: "completed", state: "idle", title: "Q",
  created_at: "2026-10-30T06:00:00Z", ended_at: "2026-10-30T06:00:03Z", result: null, error: null, cost: c, archived_at: null,
});
const DISCLAIMER = "A local estimate, not a bill";

describe("RunHeader's cost", () => {
  it("a charged cost has no estimate disclaimer", () => {
    const html = renderToStaticMarkup(createElement(RunHeader, { run: runWith({ usd: 1.5, basis: "charge", charge_state: null, cap_usd: null }), agentName: "Calc" }));
    expect(html).toContain("$1.50");
    expect(html).not.toContain(DISCLAIMER);
  });
  it("an estimated cost has it", () => {
    const html = renderToStaticMarkup(createElement(RunHeader, { run: runWith({ usd: 1.5, basis: "estimate", charge_state: null, cap_usd: null }), agentName: "Calc" }));
    expect(html).toContain("$1.50 est.");
    expect(html).toContain(DISCLAIMER);
  });
  it("a cost the provider or gateway reported says so, with no estimate disclaimer", () => {
    const html = renderToStaticMarkup(createElement(RunHeader, { run: runWith({ usd: 0.0042, basis: "reported", charge_state: null, cap_usd: null }), agentName: "Calc" }));
    expect(html).toContain("$0.0042 reported");
    expect(html).toContain("As the provider or gateway reported it");
    expect(html).not.toContain(DISCLAIMER);
  });
  it("a cost no model request was priced for says so", () => {
    const html = renderToStaticMarkup(createElement(RunHeader, { run: runWith({ usd: 0, basis: "unpriced", charge_state: null, cap_usd: null }), agentName: "Calc" }));
    expect(html).toContain("$0.0000");
    expect(html).toContain("No model request was priced");
    expect(html).not.toContain(DISCLAIMER);
  });
  it("its tokens: input, output, the cache's reads and writes, and the requests that reported none", () => {
    const tokens = { input: 12_400, output: 1_250, cache_read: 3_000, cache_write: 0, requests: 3, unmetered: 1 };
    const html = renderToStaticMarkup(createElement(RunHeader, { run: runWith({ usd: 0.0042, basis: "reported", charge_state: null, cap_usd: null, tokens }), agentName: "Calc" }));
    expect(html).toContain("12.4K in · 1,250 out · 3,000 cache read · 1 request unmetered");
    expect(html).not.toContain("cache write");
  });
  it("no tokens line when the run says none", () => {
    const html = renderToStaticMarkup(createElement(RunHeader, { run: runWith({ usd: 1.5, basis: "estimate", charge_state: null, cap_usd: null }), agentName: "Calc" }));
    expect(html).not.toContain(" out");
  });
  it("an unknown cost reads Unknown, with no estimate disclaimer", () => {
    const html = renderToStaticMarkup(createElement(RunHeader, { run: runWith({ usd: null, basis: "estimate", charge_state: null, cap_usd: null }), agentName: "Calc" }));
    expect(html).toContain("Unknown");
    expect(html).not.toContain(DISCLAIMER);
  });
});

describe("RunHeader's cost when some charges have no price", () => {
  const unknown = { usd: null, basis: "estimate" as const, charge_state: null, cap_usd: null };
  it("an ended run says what the priced charges cost and how many have no price, in place of Unknown, and why it is not the whole cost", () => {
    const html = renderToStaticMarkup(createElement(RunHeader, { run: runWith({ ...unknown, so_far_usd: 0.0421, unpriced: 2 }), agentName: "Calc" }));
    expect(html).toContain("$0.0421 est. known · 2 not priced");
    expect(html).toContain("not the whole cost");
    expect(html).not.toContain("Unknown");
  });
  it("without them, says Unknown as it always did", () => {
    const html = renderToStaticMarkup(createElement(RunHeader, { run: runWith(unknown), agentName: "Calc" }));
    expect(html).toContain("Unknown");
    expect(html).not.toContain("so far");
  });
});

it.each(["codex-cli", "claude-code-cli"] as const)("keeps %s execution in the original CLI", (runtime) => {
  const run = { ...runWith({ usd: null, basis: "estimate", charge_state: null, cap_usd: null }), status: "working", state: "working",
    cli_learning: { runtime, session_id: "source-session", turn_id: "source-turn", model: "source-model", learning_revision: null, seed_observed: false, policy_complete: true, evidence_complete: false, usage: null } } as Run;
  const html = renderToStaticMarkup(createElement(RunHeader, { run, agentName: "Coding", actions: { onStop() {}, onCancel() {} } }));
  expect(html).toContain("your CLI");
  expect(html).toContain("source-model");
  expect(html).not.toMatch(/>Stop<|Cancel run/);
});

describe.each([false, true])("completed run header, embedded %s", (embedded) => {
  it.each([
    [null, "Archive"],
    [undefined, "Unarchive"],
    ["run", "Unarchive"],
    ["agent", null],
    ["both", null],
  ] as const)("shows the archive status and available action for %s", (source, action) => {
    const base = runWith({ usd: null, basis: "estimate", charge_state: null, cap_usd: null });
    const run = { ...base, kind: "workflow" as const, agent_id: "new", archived_at: source === null ? null : base.created_at, ...(source && { archived_with: source }) };
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(<RunHeader run={run} embedded={embedded} agentName="Calc" actions={{ onArchive: () => {} }} />);
    const buttons = [...host.querySelectorAll("button")].map((b) => b.textContent?.trim()).filter((t) => t === "Archive" || t === "Unarchive");
    expect(buttons).toEqual(action ? [action] : []);
    const agent = source === "agent" || source === "both";
    const links = [...host.querySelectorAll("a")].filter((a) => a.textContent === "Agent archived");
    expect(links).toHaveLength(agent ? 1 : 0);
    if (agent) {
      expect(links[0]!.getAttribute("href")).toBe("#/agents/new/runs");
      expect(links[0]!.title).toBe("Opens the agent, where it can be unarchived.");
    }
    const chips = [...host.querySelectorAll("span")].filter((el) => el.textContent === "Archived");
    expect(chips).toHaveLength(source === "run" || source === undefined ? 1 : 0);
    for (const chip of chips) expect(chip.closest("a")).toBeNull();
    if (source === null) expect(host.textContent).not.toContain("Agent archived");
  });
});

describe("what the questions before Stop team and Remove wake say of writing", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let root: ReturnType<typeof createRoot> | undefined;
  afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

  const ARCHIVED = "2026-10-31T06:00:00Z";
  const wake = { trigger_id: "t1", why: "Look again", at: "2036-11-18T06:02:03Z" };
  /** The words of the question `button` asks on the header of a run that differs by `over`. */
  const question = (button: "Stop team" | "Remove wake", over: Partial<Run>) => {
    const run = { ...runWith({ usd: null, basis: "estimate", charge_state: null, cap_usd: null }), ...over } as Run;
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(<RunHeader run={run} agentName="Calc" team={button === "Stop team" ? { open: true } : undefined} actions={{ onStop() {}, onRemoveWake() {} }} />));
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === button)!.click());
    return document.querySelector('[role="dialog"] p, [role="alertdialog"] p, [role="dialog"], [role="alertdialog"]')!.textContent;
  };
  const STOPS = "The lead and all its workers stop, and none of them wakes by itself any more.";
  const REMOVES = "The run won't wake itself for this any more.";
  const atWork = { status: "working", state: "working", ended_at: null } as const;

  it.each([
    ["an ordinary run at work", atWork, `${STOPS} You can still write to the lead.`],
    ["an archived run at work", { ...atWork, archived_at: ARCHIVED }, STOPS],
    ["a run at work that waits on a spent model key", { ...atWork, on_model_key_spent: "wait" }, STOPS],
    ["a failed lead with its team open", { status: "failed", error: { code: "harness_error", message: "The model stopped." } }, STOPS],
    ["a cancelled lead with its team open", { status: "cancelled" }, STOPS],
  ] as const)("Stop team, %s", (_, over, words) => {
    expect(question("Stop team", over as Partial<Run>)).toContain(words);
    if (words === STOPS) expect(document.body.textContent).not.toContain("You can still write");
  });

  it.each([
    ["an ordinary resting run", {}, `${REMOVES} You can still write to it.`],
    ["an archived run", { archived_at: ARCHIVED }, REMOVES],
    ["a resting run that waits on a spent model key", { on_model_key_spent: "wait" }, REMOVES],
    ["a failed run that the wake opens again", { status: "failed", error: { code: "harness_error", message: "The model stopped." } }, REMOVES],
  ] as const)("Remove wake, %s", (_, over, words) => {
    expect(question("Remove wake", { ...over, wake } as Partial<Run>)).toContain(words);
    if (words === REMOVES) expect(document.body.textContent).not.toContain("You can still write");
  });
});
