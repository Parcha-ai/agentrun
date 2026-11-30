// A race's judges: two ways to judge its lanes, each a run under the race's label, with `role` saying which. Neither is
// race code: each is a document any app can run (packages/agentrun/lib/race/), and the race only says what it hands one.
//
// - The quick judge is a workflow of Jev decisions (answer-judge.json): every lane's final answer scored on a rubric,
//   then the best one picked, with probabilities. Seconds, a fraction of a cent. The race page starts it once every lane
//   has ended.
// - The deep judge is an agent (deep-judge.json) on a harness and model a person picks, given every lane's whole record
//   (its run export, GET /runs/{id}/export) as files, and an output schema its scorecard is read from. On request.
//
// Both see the lanes blind: each lane is a letter, in an order drawn from the race's label, and the judge's run keeps
// which letter is which lane in its labels (`blind.<letter>`: the lane's number), so the race page names them after.
import answerJudge from "./judges/answer-judge.json";
import deepJudge from "./judges/deep-judge.json";
import type { Definition } from "./agentForm";
import { type LaneChoice, LANE_KEY, RACE_KEY, ROLE_KEY } from "./race";
import type { Run } from "./v2";

/** The values of a judge's role label (race.ts ROLE_KEY). */
export const QUICK_JUDGE = "quick-judge";
export const DEEP_JUDGE = "deep-judge";
/** The label key prefix that keeps which letter stands for which lane. */
const BLIND = "blind.";
/** What the quick judge's run may spend, in dollars: it starts on its own, so it is capped. Jev's decisions over a race's
 *  answers cost a fraction of a cent; a race whose answers run to megabytes pauses at the cap until a person raises it. */
export const QUICK_JUDGE_CAP_USD = 0.25;
/** What the deep judge may spend by default, in dollars. */
export const DEEP_JUDGE_CAP_USD = 3;
/** The documents, as they ship with the CLI, so `agentrun race judge` asks the same questions. */
export const ANSWER_JUDGE = answerJudge as unknown as Record<string, unknown>;
export const DEEP_JUDGE_DOC = deepJudge as { name: string; instructions: string; tools: string[]; output_schema: unknown };

/** What a judge sends: its agent (POST /agents) and one run of it (POST /agents/{id}/runs). */
export type JudgeStart = {
  agent: Definition & { id: string };
  run: { input: unknown; labels: Record<string, string>; max_cost_usd?: number; file_ids?: string[] };
};

/** FNV-1a over `text`: a stable number to order lanes by, the same on every reader. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}

/** The most characters an agent id takes (the server's ID). */
const ID_MAX = 128;

/** A judge's agent id: `race-<label>-<rest>`. A label too long to fit is cut, with its hash beside the cut, so the id
 *  stays the race's own and under ID_MAX for any label a run carries. */
export function judgeAgentId(label: string, rest: string): string {
  const id = `race-${label}-${rest}`;
  if (id.length <= ID_MAX) return id;
  const tag = hash(label).toString(16).padStart(8, "0");
  return `race-${label.slice(0, ID_MAX - rest.length - tag.length - 7)}-${tag}-${rest}`;
}

/** The race's lanes as a judge sees them: a letter each (A, B, ...), in an order drawn from the race's label and each
 *  lane's run id, so it says nothing of the lane's number, harness or model, and the same race always deals the same. */
export function blinded(label: string, lanes: readonly Run[]): { id: string; run: Run }[] {
  return [...lanes]
    .sort((a, b) => hash(`${label}/${a.run_id}`) - hash(`${label}/${b.run_id}`) || (a.run_id < b.run_id ? -1 : 1))
    .map((run, i) => ({ id: String.fromCharCode(65 + i), run }));
}

/** The labels a judge's run carries: the race's, its role, and each letter's lane. */
function judgeLabels(label: string, role: string, blind: { id: string; run: Run }[], extra: Record<string, string> = {}): Record<string, string> {
  return { [RACE_KEY]: label, [ROLE_KEY]: role, ...extra, ...Object.fromEntries(blind.map((b) => [`${BLIND}${b.id}`, b.run.labels?.[LANE_KEY] ?? b.run.run_id])) };
}

/** The task every lane ran: the first lane's input (`content`, as a race starts each), else its title. */
export function taskOf(lanes: readonly Run[]): string {
  const input = lanes[0]?.input as { content?: unknown } | undefined;
  return typeof input?.content === "string" && input.content.trim() ? input.content : (lanes[0]?.title ?? "");
}

/** A lane's final answer, or what stands for none. */
export const answerOf = (run: Run) => run.result?.final_answer?.trim() || `This lane gave no answer: its run ${run.status}.`;

/** What the quick judge of race `label` sends: one agent a race (its id the race's, so a second page, or the same one
 *  again, finds the first one's) and one run of it over the lanes' answers, capped at `maxCostUsd`. */
export function quickJudgeStart(label: string, lanes: readonly Run[], maxCostUsd = QUICK_JUDGE_CAP_USD): JudgeStart {
  const blind = blinded(label, lanes);
  return {
    agent: { id: judgeAgentId(label, "quick-judge"), version: 1, name: `Race ${label}, quick judge`, workflow: ANSWER_JUDGE, tools: [], skills: [] },
    run: { input: { task: taskOf(lanes), answers: blind.map((b) => ({ id: b.id, answer: answerOf(b.run) })) }, max_cost_usd: maxCostUsd, labels: judgeLabels(label, QUICK_JUDGE, blind) },
  };
}

/** A lane's record as the deep judge reads it: its export, with its agent's name (which says the lane's number) as its
 *  letter, as a file named for the letter. */
export function laneRecord(bundle: unknown, id: string): File {
  const b = (bundle && typeof bundle === "object" ? bundle : {}) as { agent?: Record<string, unknown> };
  return new File([JSON.stringify({ ...b, agent: { ...b.agent, name: `Lane ${id}` } })], `lane-${id}.json`, { type: "application/json" });
}

/** What the deep judge of race `label` sends, on `choice`, over the lanes' records already sent as `fileIds` (in the
 *  blind order). Its id names the race and `ask`, one id a judgment asked for (the page's): the same ask sent again after
 *  a lost answer finds the agent that answer made, and a new ask, on whatever harness and model, makes a new one. */
export function deepJudgeStart(label: string, lanes: readonly Run[], choice: LaneChoice, fileIds: string[], ask: string, maxCostUsd = DEEP_JUDGE_CAP_USD): JudgeStart {
  const blind = blinded(label, lanes);
  const doc = DEEP_JUDGE_DOC;
  return {
    agent: { id: judgeAgentId(label, `judge-${ask}`), version: 1, name: `Race ${label}, judge ${ask}`, instructions: doc.instructions, tools: doc.tools, output_schema: doc.output_schema, harness: choice.harness, model: choice.model, skills: [] },
    run: {
      input: { content: `Judge the race. Every lane was given this task:\n\n${taskOf(lanes)}\n\nTheir records: ${blind.map((b) => `inputs/lane-${b.id}.json`).join(", ")}.` },
      file_ids: fileIds,
      max_cost_usd: maxCostUsd,
      labels: judgeLabels(label, DEEP_JUDGE, blind, { harness: choice.harness, model: choice.model }),
    },
  };
}

/** Which lane each letter of a judge's run stands for, by its labels, among `lanes`. */
export function unblind(judge: Run, lanes: readonly Run[]): Map<string, Run> {
  const out = new Map<string, Run>();
  for (const [key, value] of Object.entries(judge.labels ?? {})) {
    if (!key.startsWith(BLIND)) continue;
    const lane = lanes.find((r) => r.labels?.[LANE_KEY] === value || r.run_id === value);
    if (lane) out.set(key.slice(BLIND.length), lane);
  }
  return out;
}

/** A race's judges by role: the newest quick judge, and every deep judge, newest first. */
export function judgesOf(runs: readonly Run[]): { quick?: Run; deep: Run[] } {
  const newest = (a: Run, b: Run) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0);
  const byRole = (role: string) => runs.filter((r) => r.labels?.[ROLE_KEY] === role).sort(newest);
  return { quick: byRole(QUICK_JUDGE)[0], deep: byRole(DEEP_JUDGE) };
}

/** A harness as capabilities list it (RaceStart's): whether it runs here, its default model and the models offered. */
export type JudgeHarness = { id: string; available: boolean; default_model?: string | null; models?: string[] };
export const modelsOf = (h: JudgeHarness) => (h.models?.length ? h.models : h.default_model ? [h.default_model] : []);

/** The deep judge's first pick: Claude Code on an Opus model where this server runs it, else the first harness that runs
 *  here, on its default model. */
export function judgePick(harnesses: readonly JudgeHarness[]): LaneChoice | null {
  const runnable = harnesses.filter((h) => h.available && modelsOf(h).length);
  const claude = runnable.find((h) => h.id === "claude-agent");
  if (claude) {
    const opus = modelsOf(claude).find((m) => /opus/i.test(m));
    return { harness: claude.id, model: opus ?? claude.default_model ?? modelsOf(claude)[0] };
  }
  const h = runnable[0];
  return h ? { harness: h.id, model: h.default_model ?? modelsOf(h)[0] } : null;
}
