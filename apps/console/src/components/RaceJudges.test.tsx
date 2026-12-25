import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { RaceJudges } from "./RaceJudges";
import fixture from "@/lib/scorecard.fixture.json";
import { QUICK_JUDGE, QUICK_JUDGE_CAP_USD } from "@/lib/raceJudges";
import type { Run } from "@/lib/v2";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const TASK = "What is the highest point in Puerto Rico, and how tall is it in meters? Look it up and cite one URL.";
const run = (id: string, labels: Record<string, string>, over: Partial<Run> = {}): Run => ({
  sha: null, updated_at: "2026-11-29T10:00:00Z", poll_after_ms: 0, place: { mode: "runner" }, run_id: id, agent_id: `a-${id}`, agent_version: 1, revision: `rv-${id}`,
  kind: "agentic", status: "completed", state: "idle", title: "What is the highest point in Puerto Rico, and how tall is it in meters? Look it…",
  created_at: "2026-11-29T10:00:00Z", ended_at: "2026-11-29T10:01:00Z", input: { content: TASK }, result: { final_answer: `Cerro de Punta, says ${id}.`, output: null },
  error: null, cost: { usd: 0.01, basis: "estimate", charge_state: null, cap_usd: 1 }, archived_at: null, labels, ...over,
} as Run);
/** A run as the race's list read gives it: no input, no result. Only `getRun` reads those. */
const listed = (r: Run): Run => { const { input: _i, result: _r, ...rest } = r; return rest as Run; };

/** A fake server holding whole runs: `getRun` reads them whole, the race passes their list copies. */
function server(lanes: Run[]) {
  const whole = new Map(lanes.map((r) => [r.run_id, r]));
  const started: { agent: string; body: Record<string, unknown>; key: string }[] = [];
  const v2 = {
    getRun: async (id: string) => whole.get(id)!,
    createAgent: async () => ({ revision: "rv-judge" }),
    listRevisions: async () => ({ revisions: [], next_cursor: null }),
    startRun: async (agent: string, body: Record<string, unknown>, key: string) => {
      started.push({ agent, body, key });
      const judge = run("judge", body.labels as Record<string, string>, { status: "completed", result: { final_answer: "", output: fixture.decisions } as Run["result"] });
      whole.set(judge.run_id, judge);
      return judge;
    },
  };
  return { v2, started, whole };
}

async function settle() { for (let i = 0; i < 20; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); }

describe("RaceJudges", () => {
  const lanes = [1, 2, 3, 4].map((n) => run(`r${n}`, { race: "bench", lane: String(n), harness: `h${n}`, model: `m${n}` }));

  it("the quick judge starts once every lane has ended, over each lane's whole answer and task, though the race passes list copies", async () => {
    const { v2, started, whole } = server(lanes);
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    let reads = 0;
    const show = (judges: Run[]) => act(() => root!.render(createElement(RaceJudges, {
      v2: v2 as never, label: "bench", lanes: lanes.map(listed), judges, harnesses: [], now: Date.now(), onStarted: () => { reads++; },
    })));
    show([]);
    await settle();

    expect(started).toHaveLength(1);
    expect(started[0].key).toBe("race-bench-quick-judge");
    expect(QUICK_JUDGE_CAP_USD).toBe(0.25);
    expect(started[0].body.max_cost_usd).toBe(QUICK_JUDGE_CAP_USD);
    const input = started[0].body.input as { task: string; answers: { answer: string }[] };
    expect(input.task).toBe(TASK);
    expect(input.answers.map((a) => a.answer).sort()).toEqual(lanes.map((r) => `Cerro de Punta, says ${r.run_id}.`).sort());
    expect(reads).toBe(1);

    // The race read again: its list copy of the judge has no result, and the scorecard is read whole and stays.
    const judge = listed(whole.get("judge")!);
    expect(judge.labels?.role).toBe(QUICK_JUDGE);
    show([judge]);
    await settle();
    expect(host.querySelector("[data-quick-judge] [data-scorecard-winner]")?.textContent).toContain("43% likely the best");
    show([{ ...judge }]);
    await settle();
    expect(host.querySelectorAll("[data-quick-judge] [data-scorecard-entry]")).toHaveLength(4);
    expect(started).toHaveLength(1);
  });

  it("no judge starts while a lane is still working", async () => {
    const { v2, started } = server(lanes);
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const working = lanes.map((r, i) => (i === 0 ? { ...listed(r), status: "working", state: "working", ended_at: null } as Run : listed(r)));
    act(() => root!.render(createElement(RaceJudges, { v2: v2 as never, label: "bench", lanes: working, judges: [], harnesses: [], now: Date.now(), onStarted: () => {} })));
    await settle();
    expect(started).toHaveLength(0);
    expect(host.querySelector("[data-quick-judge]")?.textContent).toContain("It starts when every lane has ended.");
  });

  it("a quick judge paused at its cap says so, links its run and stops reading it until the person comes back", async () => {
    const pending = { kind: "budget", cap_usd: 0.25, spent_usd: 0.2, held_usd: 0, needs_usd: 0.07, least_cap_usd: 0.28, suggested_cap_usd: 1, said: "The cap refused the next decision.", at: "2026-11-29T10:02:00Z", node: "winner" };
    const parked = run("q", { race: "bench", role: QUICK_JUDGE }, { status: "input_required", state: "idle", ended_at: null, result: null, pending } as Partial<Run>);
    const { v2, whole } = server(lanes);
    whole.set("q", parked);
    let reads = 0;
    const api = { ...v2, getRun: async (id: string) => { if (id === "q") reads++; return v2.getRun(id); } };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(RaceJudges, { v2: api as never, label: "bench", lanes: lanes.map(listed), judges: [listed(parked)], harnesses: [], now: Date.now(), onStarted: () => {} })));
    await settle();

    const quick = host.querySelector("[data-quick-judge]")!;
    expect(quick.textContent).toContain("Paused at its $0.25 spend cap");
    expect(quick.textContent).toContain("needs at least $0.07");
    expect(quick.textContent).not.toContain("Jev is judging");
    expect(quick.querySelector(".animate-spin")).toBeNull();
    const link = [...quick.querySelectorAll("a")].find((a) => a.textContent === "Open its run");
    expect(link?.getAttribute("href")).toBe("#/runs/q");

    // It waits on a person: no read a second later, one when the person comes back to the page.
    expect(reads).toBe(1);
    await act(async () => { await new Promise((r) => setTimeout(r, 1_200)); });
    expect(reads).toBe(1);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(reads).toBe(2);
  });

  it("a paused quick judge says only what its run carries", async () => {
    const pending = { kind: "budget", cap_usd: 0.25, said: "The cap refused the next decision.", at: "2026-11-29T10:02:00Z" };
    const parked = run("q", { race: "bench", role: QUICK_JUDGE }, { status: "input_required", state: "idle", ended_at: null, result: null, pending } as Partial<Run>);
    const { v2, whole } = server(lanes);
    whole.set("q", parked);
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(RaceJudges, { v2: v2 as never, label: "bench", lanes: lanes.map(listed), judges: [listed(parked)], harnesses: [], now: Date.now(), onStarted: () => {} })));
    await settle();
    const quick = host.querySelector("[data-quick-judge]")!;
    expect(quick.textContent).toContain("Paused at its $0.25 spend cap");
    expect(quick.textContent).not.toContain("needs");
  });

  it("the deep judge asked again after a lost answer sends the same start, so the server finds its run; a new judgment is a new agent and key", async () => {
    const { v2, started } = server(lanes);
    const uploads: string[] = [];
    let lose = true;
    const startRun = v2.startRun;
    const api = {
      ...v2,
      runExport: async (id: string) => ({ format: "agentrun.share/1", agent: { kind: "agentic", name: `lane of ${id}` }, rows: [] }),
      startRun: async (agent: string, body: Record<string, unknown>, key: string) => {
        const run = await startRun(agent, body, key);
        if (lose) { lose = false; throw new Error("the connection closed before the answer"); }
        return run;
      },
    };
    const quick = listed(run("q", { race: "bench", role: QUICK_JUDGE }, { status: "completed" }));
    const harnesses = [{ id: "claude-agent", available: true, default_model: "anthropic/claude-opus-5.5" }];
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(RaceJudges, {
      v2: api as never, label: "bench", lanes: lanes.map(listed), judges: [quick], harnesses, now: Date.now(), onStarted: () => {},
      upload: async (file: File) => { uploads.push(file.name); return { file_id: `f${uploads.length}` }; },
    })));
    await settle();
    const judge = () => [...host.querySelectorAll("[data-deep-judge] button")].find((b) => /Judge/.test(b.textContent ?? "")) as HTMLButtonElement;

    act(() => judge().click());
    await settle();
    expect(host.querySelector("[data-deep-judge]")?.textContent).toContain("The judge did not start");
    act(() => judge().click());
    await settle();
    expect(started).toHaveLength(2);
    expect(started[1].agent).toBe(started[0].agent);
    expect(started[1].key).toBe(started[0].key);
    expect(uploads).toHaveLength(4);

    act(() => judge().click());
    await settle();
    expect(started).toHaveLength(3);
    expect(started[2].agent).not.toBe(started[0].agent);
    expect(started[2].key).not.toBe(started[0].key);
    expect(started[2].agent).toMatch(/^race-bench-judge-[0-9a-f]{12}$/);
    expect(uploads).toHaveLength(8);
  });
});

describe("RaceJudges, words that can't be shown yet", () => {
  const lanes = [1, 2].map((n) => run(`r${n}`, { race: "bench", lane: String(n), harness: `h${n}`, model: `m${n}` }));
  const text_not_ready = { retry_after_ms: 5000, message: "The run finished. Its answer can't be shown yet." };
  const show = async (v2: unknown, judges: Run[]) => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(RaceJudges, { v2: v2 as never, label: "bench", lanes: lanes.map(listed), judges, harnesses: [], now: Date.now(), onStarted: () => {} })));
    await settle();
    return host;
  };

  it("starts no judge over a lane whose answer can't be shown", async () => {
    const { v2, started, whole } = server(lanes);
    whole.set("r1", { ...lanes[0]!, result: null, text_not_ready } as Run);
    const host = await show(v2, []);
    expect(started).toHaveLength(0);
    expect(host.textContent).toContain("A lane's answer can't be shown yet. Try again in a minute.");
  });

  it("says a judge's own result can't be shown yet", async () => {
    const { v2, whole } = server(lanes);
    const judge = run("q", { race: "bench", role: QUICK_JUDGE }, { result: null, text_not_ready } as Partial<Run>);
    whole.set("q", judge);
    const host = await show(v2, [listed(judge)]);
    expect(host.querySelector("[data-quick-judge]")?.textContent).toContain(text_not_ready.message);
  });
});
