import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/client";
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

  it("neither judge sends the browser zone offered for a person's words", async ({ onTestFinished }) => {
    const options = Intl.DateTimeFormat().resolvedOptions();
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ ...options, timeZone: "Europe/London" });
    onTestFinished(() => { zone.mockRestore(); });
    const bodies: Record<string, unknown>[] = [];
    const client = createClient({ fetch: async (url, init) => {
      if (url === "/v2/capabilities") return Response.json({ features: { messages: { time_zone: true } } });
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({});
    } });
    await client.capabilities();
    await client.startRun("lane", { input: { content: TASK } }, "lane-key");
    const api = {
      ...client, ...server(lanes).v2, startRun: client.startRun,
      runExport: async () => ({ format: "agentrun.share/1", rows: [] }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(RaceJudges, {
      v2: api as never, label: "bench", lanes: lanes.map(listed), judges: [], now: Date.now(), onStarted: () => {},
      harnesses: [{ id: "claude-agent", available: true, default_model: "anthropic/claude-opus-5.5" }],
      upload: async (file) => ({ file_id: file.name }),
    })));
    await settle();
    const judge = [...host.querySelectorAll<HTMLButtonElement>("[data-deep-judge] button")].find((b) => /Judge/.test(b.textContent ?? ""));
    act(() => judge!.click());
    await settle();
    expect(bodies).toHaveLength(3);
    expect(bodies[0].time_zone).toBe("Europe/London");
    expect(bodies[1]).toMatchObject({ labels: { role: "quick-judge" } });
    expect(bodies[2]).toMatchObject({ labels: { role: "deep-judge" } });
    expect(bodies.slice(1).map((body) => Object.hasOwn(body, "time_zone"))).toEqual([false, false]);
  });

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
    expect(quick.textContent!.split("Paused at its")).toHaveLength(2);
    expect(quick.querySelector("[data-run-why]")).toBeNull();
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

  const ERROR = "The judge's model refused the request.";
  const failed = (id: string, labels: Record<string, string>) => run(id, labels, { status: "failed", result: null, error: { code: "run_failed", message: ERROR, retryable: false } });
  /** The judges, shown over ended lanes with `judge` already started; `api` adds what the judge's own lane reads. */
  async function shown(judge: Run) {
    const { v2, whole } = server(lanes);
    whole.set(judge.run_id, judge);
    const api = { ...v2, getTimeline: async () => ({ run_id: judge.run_id, status: judge.status, state: judge.state, rows: [], drop: [], reset: false, unchanged: false, final: true, has_more: false, next_after: 0 }) };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(RaceJudges, { v2: api as never, label: "bench", lanes: lanes.map(listed), judges: [listed(judge)], harnesses: [], now: Date.now(), onStarted: () => {} })));
    await settle();
    return host;
  }

  it("a failed quick judge says its run's own error beside its link, once", async () => {
    const quick = (await shown(failed("q", { race: "bench", role: QUICK_JUDGE }))).querySelector("[data-quick-judge]")!;
    expect(quick.textContent!.split(ERROR)).toHaveLength(2);
    expect(quick.querySelector("[data-run-why]")?.className).toContain("line-clamp-2");
    expect(quick.querySelector("a[href='#/runs/q']")).toBeTruthy();
  });

  it("a failed deep judge says why once in its box, in its lane's head", async () => {
    const box = (await shown(failed("d", { race: "bench", role: "deep-judge" }))).querySelector("[data-deep-judge]")!;
    expect(box.textContent!.split(ERROR)).toHaveLength(2);
    expect(box.querySelector("[data-race-lane='d'] header [data-run-why]")).toBeTruthy();
    expect(box.querySelector("summary [data-run-why]")).toBeNull();
  });

  it.each(["working", "completed"] as const)("judges that are %s, with no wake, write no sentence", async (status) => {
    for (const role of [QUICK_JUDGE, "deep-judge"]) {
      const host = await shown(run("j", { race: "bench", role }, status === "working" ? { status, state: "working", ended_at: null, result: null } : {}));
      expect(host.querySelector("[data-race-judges]")).toBeTruthy();
      expect(host.querySelector("[data-run-why]")).toBeNull();
      act(() => root!.unmount()); root = undefined; document.body.innerHTML = "";
    }
  });
});
