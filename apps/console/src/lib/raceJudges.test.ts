import { describe, expect, it } from "vitest";
import { lanesOf, readRace } from "./race";
import { answerOf, blinded, judgeAgentId, DEEP_JUDGE, DEEP_JUDGE_CAP_USD, deepJudgeStart, judgePick, judgesOf, laneRecord, QUICK_JUDGE, QUICK_JUDGE_CAP_USD, quickJudgeStart, taskOf, unblind } from "./raceJudges";
import type { Run } from "./v2";

const TASK = "What is the highest point in Puerto Rico?";
const run = (id: string, labels: Record<string, string>, over: Partial<Run> = {}): Run => ({
  sha: null, updated_at: "2026-11-29T10:00:00Z", poll_after_ms: 0, place: { mode: "runner" }, run_id: id, agent_id: `a-${id}`, agent_version: 1, revision: `rv-${id}`,
  kind: "agentic", status: "completed", state: "idle", title: "What is the highest…", created_at: "2026-11-29T10:00:00Z", ended_at: "2026-11-29T10:01:00Z",
  input: { content: TASK }, result: { final_answer: `Answer of ${id}`, output: null }, error: null,
  cost: { usd: 0.01, basis: "estimate", charge_state: null, cap_usd: 1 }, archived_at: null, labels, ...over,
} as Run);
const lanes = [1, 2, 3, 4].map((n) => run(`r${n}`, { race: "x", lane: String(n), harness: `h${n}`, model: `m${n}` }));

const read = (file: Blob) => new Promise<string>((done) => { const r = new FileReader(); r.onload = () => done(String(r.result)); r.readAsText(file); });

describe("a race's judges", () => {
  it("are never lanes: a run with a role works on the race beside them", () => {
    const judge = run("j", { race: "x", role: QUICK_JUDGE });
    expect(lanesOf([lanes[0], judge, lanes[1]]).map((r) => r.run_id)).toEqual(["r1", "r2"]);
  });

  it("are read with the race and counted apart from its lanes", async () => {
    const judge = run("j", { race: "x", role: DEEP_JUDGE });
    const read = await readRace({ listRuns: async () => ({ runs: [...lanes, judge], next_cursor: null }) } as never, "x");
    expect(read.lanes).toHaveLength(4);
    expect(read.judges.map((r) => r.run_id)).toEqual(["j"]);
    expect(read.more).toBe(0);
  });

  it("see the lanes blind: a letter each, in an order drawn from the race's label, the same on every read", () => {
    const one = blinded("race-1", lanes).map((b) => [b.id, b.run.run_id]);
    expect(one.map(([id]) => id)).toEqual(["A", "B", "C", "D"]);
    expect(blinded("race-1", [...lanes].reverse()).map((b) => [b.id, b.run.run_id])).toEqual(one);
    // Another race deals the same runs another way, and the lane order never decides it.
    const orders = new Set(["race-1", "race-2", "race-3", "race-4", "race-5"].map((l) => blinded(l, lanes).map((b) => b.run.run_id).join()));
    expect(orders.size).toBeGreaterThan(1);
  });

  it("the quick judge sends every final answer by letter and keeps which letter is which lane in its labels", () => {
    const sent = quickJudgeStart("race-1", lanes);
    expect(sent.agent).toMatchObject({ id: "race-race-1-quick-judge", version: 1, tools: [] });
    expect((sent.agent.workflow as { name: string }).name).toBe("answer-judge");
    const input = sent.run.input as { task: string; answers: { id: string; answer: string }[] };
    expect(input.task).toBe(TASK);
    expect(JSON.stringify(input)).not.toMatch(/\bh[1-4]\b|\bm[1-4]\b|lane/);
    expect(sent.run.labels).toMatchObject({ race: "race-1", role: QUICK_JUDGE });
    const judge = run("j", sent.run.labels);
    const map = unblind(judge, lanes);
    for (const a of input.answers) expect(a.answer).toBe(`Answer of ${map.get(a.id)!.run_id}`);
  });

  it("the quick judge's run is capped, at a few cents' worth of decisions and below the deep judge's cap", () => {
    expect(QUICK_JUDGE_CAP_USD).toBe(0.25);
    expect(QUICK_JUDGE_CAP_USD).toBeGreaterThan(0);
    expect(QUICK_JUDGE_CAP_USD).toBeLessThan(DEEP_JUDGE_CAP_USD);
    expect(quickJudgeStart("race-1", lanes).run.max_cost_usd).toBe(QUICK_JUDGE_CAP_USD);
  });

  it("a lane with no answer is still judged, as one that gave none", () => {
    expect(answerOf(run("f", {}, { status: "failed", result: null }))).toBe("This lane gave no answer: its run failed.");
  });

  it("the deep judge runs the judge document on the picked harness and model, over the lanes' records as files", () => {
    const sent = deepJudgeStart("race-1", lanes, { harness: "claude-agent", model: "opus" }, ["f1", "f2", "f3", "f4"], "k2");
    expect(sent.agent).toMatchObject({ id: "race-race-1-judge-k2", harness: "claude-agent", model: "opus", tools: ["read"] });
    expect(sent.agent.output_schema).toMatchObject({ required: ["summary", "winner", "ranking", "entries"] });
    expect(sent.run.file_ids).toEqual(["f1", "f2", "f3", "f4"]);
    expect(sent.run.max_cost_usd).toBe(DEEP_JUDGE_CAP_USD);
    expect(sent.run.labels).toMatchObject({ race: "race-1", role: DEEP_JUDGE, harness: "claude-agent", model: "opus", "blind.A": expect.any(String) });
    expect((sent.run.input as { content: string }).content).toContain("inputs/lane-A.json");
  });

  it("a lane's record goes as its letter: the agent's name, which says the lane's number, is replaced", async () => {
    const file = laneRecord({ format: "agentrun.share/1", agent: { kind: "agentic", name: "Race x, lane 3" }, rows: [] }, "B");
    expect(file.name).toBe("lane-B.json");
    expect(JSON.parse(await read(file)).agent).toEqual({ kind: "agentic", name: "Lane B" });
  });

  it("are found by role: the newest quick judge and every deep judge, newest first", () => {
    const q1 = run("q1", { role: QUICK_JUDGE }, { created_at: "2026-11-29T10:00:00Z" });
    const q2 = run("q2", { role: QUICK_JUDGE }, { created_at: "2026-11-29T11:00:00Z" });
    const d1 = run("d1", { role: DEEP_JUDGE }, { created_at: "2026-11-29T10:00:00Z" });
    const d2 = run("d2", { role: DEEP_JUDGE }, { created_at: "2026-11-29T12:00:00Z" });
    const found = judgesOf([q1, d1, q2, d2]);
    expect(found.quick?.run_id).toBe("q2");
    expect(found.deep.map((r) => r.run_id)).toEqual(["d2", "d1"]);
    expect(taskOf(lanes)).toBe(TASK);
  });

  it("the deep judge is first offered Claude Code on an Opus model where it runs here, else the first harness that runs", () => {
    const claude = { id: "claude-agent", available: true, default_model: "anthropic/claude-sonnet-5.5", models: ["anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"] };
    const pi = { id: "pi", available: true, default_model: "anthropic/claude-sonnet-5.5" };
    expect(judgePick([pi, claude])).toEqual({ harness: "claude-agent", model: "anthropic/claude-opus-5.5" });
    expect(judgePick([{ ...claude, available: false }, pi])).toEqual({ harness: "pi", model: "anthropic/claude-sonnet-5.5" });
    expect(judgePick([{ id: "codex", available: true }])).toBeNull();
  });

  it("a judge's agent id fits the server's 128 characters for any race label, and stays the race's own", () => {
    expect(judgeAgentId("race-1", "quick-judge")).toBe("race-race-1-quick-judge");
    const long = "x".repeat(110), other = `${"x".repeat(109)}y`;
    for (const rest of ["quick-judge", "judge-0123456789ab"]) {
      const id = judgeAgentId(long, rest);
      expect(id.length).toBeLessThanOrEqual(128);
      expect(id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
      expect(id.endsWith(`-${rest}`)).toBe(true);
      expect(judgeAgentId(other, rest)).not.toBe(id);
    }
    expect(deepJudgeStart("y".repeat(110), lanes, { harness: "pi", model: "m" }, [], "0123456789ab").agent.id.length).toBeLessThanOrEqual(128);
    expect(quickJudgeStart("y".repeat(110), lanes).agent.id.length).toBeLessThanOrEqual(128);
  });
});
