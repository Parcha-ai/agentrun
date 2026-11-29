// A race: 2 to 4 runs of one task, each on its own harness and model, grouped by one `race:<label>` label and watched side
// by side (#/races/<label>). The label is the race's only record: no table, no server change. A lane's own label
// (`lane:<n>`) orders the lanes, never their start times, so the order says nothing about who started first.
import { type Definition, defaultTools, type ToolOffer } from "./agentForm";
import { type Client, ClientError } from "./client";
import { runnerShellOf } from "./computers";
import { tokensWords } from "./format";
import { uuid } from "./idempotency";
import { newAgentPlace, type Places } from "./place";
import { steps } from "./timeline";
import type { ComputerKindView, Run, TimelineRow } from "./v2";

/** The label key that names a race, the one that numbers its lanes, and the one that marks a run that works on the race
 *  without being a lane (a judge: raceJudges.ts). */
export const RACE_KEY = "race";
export const LANE_KEY = "lane";
export const ROLE_KEY = "role";
/** At most this many lanes are watched at once. */
export const MAX_LANES = 4;
/** How long each lane's timeline read waits for news. The server speaks HTTP/1.1 and a browser keeps 6 connections per
 *  origin: four lanes on the usual 25 s wait would hold four of them, so a lane asks again every few seconds instead. */
export const LANE_WAIT_MS = 3_000;
/** How many runs one page of the race asks for, and how many pages one read of it follows at most (200 runs): a label
 *  reused past that is told as "at least". */
const RACE_READ = 50;
export const RACE_PAGES = 4;

/** GET /runs' label filter for race `label`. */
export const raceFilter = (label: string) => `${RACE_KEY}:${label}`;

const ENDED = new Set(["completed", "failed", "cancelled"]);
const laneOrder = new Intl.Collator(undefined, { numeric: true });

/** A race's lanes: by their lane label (a number read as a number), the run id breaking a tie, at most MAX_LANES. A run
 *  with no lane label (one started by hand with the race's label alone) comes after every numbered lane. */
export function lanesOf(runs: readonly Run[]): Run[] {
  const lane = (r: Run) => r.labels?.[LANE_KEY];
  // A run with a role (raceJudges.ts ROLE_KEY: a judge) works on the race; it is never a lane.
  runs = runs.filter((r) => r.labels?.[ROLE_KEY] === undefined);
  const unnumbered = (r: Run) => (lane(r) === undefined ? 1 : 0);
  return [...runs].sort((a, b) => unnumbered(a) - unnumbered(b) || laneOrder.compare(lane(a) ?? "", lane(b) ?? "") || (a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0)).slice(0, MAX_LANES);
}

/** Race `label`'s lanes, and how many of its runs past MAX_LANES are not shown. GET /runs lists the newest first, so
 *  every page is read (up to RACE_PAGES) before the lanes are chosen: an older run with a lower lane still makes the
 *  first four. `atLeast` when pages were left unread, so there may be more than it counted. Archived runs are not read
 *  (the runs list's default), so not counted. */
export async function readRace(v2: Pick<Client, "listRuns">, label: string): Promise<{ lanes: Run[]; judges: Run[]; more: number; atLeast: boolean }> {
  // By run id: GET /runs pages by offset, so a run started between two page reads shifts the next page onto a run
  // already read, which counts once.
  const runs = new Map<string, Run>();
  let cursor: string | null = null;
  for (let page = 0; page < RACE_PAGES; page++) {
    const read: { runs: Run[]; next_cursor: string | null } = await v2.listRuns(RACE_READ, cursor, { label: raceFilter(label) });
    for (const run of read.runs) if (!runs.has(run.run_id)) runs.set(run.run_id, run);
    cursor = read.next_cursor;
    if (!cursor) break;
  }
  const all = [...runs.values()];
  const judges = all.filter((r) => r.labels?.[ROLE_KEY] !== undefined);
  return { lanes: lanesOf(all), judges, more: Math.max(0, all.length - judges.length - MAX_LANES), atLeast: cursor !== null };
}

/** A race starts with at least this many lanes. */
export const MIN_LANES = 2;
/** Every lane's instructions: the task itself is the run's input, the same on every lane. */
const LANE_INSTRUCTIONS = "Do the task you are given.";
/** What one lane runs on. */
export type LaneChoice = { harness: string; model: string };
/** What a lane works with: its tools. */
export type LaneKit = { tools: string[] };

/** A lane's kit, a new agent's on this server: every tool its harness runs here (agentForm.ts defaultTools), with the
 *  shell where the server's default place is a box, and on the runner what the no-computer choice's shell runs there
 *  (runnerShellOf by the served computers list `kinds`: bash on Archil's exec in Mode 2). It names no place: the server
 *  puts the agent where it puts a new agent with these tools (its defaultPlaceOf, mirrored in agentForm.ts): the box only
 *  with a shell tool where the default is a box, so an adapter harness's lane (no shell) runs on the runner, where Claude
 *  Code's login works and no box starts. */
export function laneKit(harness: string, offers: ToolOffer[], places: Places | null | undefined, kinds: readonly ComputerKindView[] | null | undefined): LaneKit {
  return { tools: defaultTools(harness, offers, newAgentPlace(places), runnerShellOf({ kind: "none" }, kinds)) };
}

/** What a lane sends: its agent (POST /agents) and a run of it (POST /agents/{id}/runs). */
export type LaneStart = { agent: Definition & { id: string }; run: { input: { content: string }; max_cost_usd: number; labels: Record<string, string> } };

/** What lane `n` of race `label` sends. The agent is the console's own, as any it makes, so it is edited, archived and
 *  deleted as one. Its id is the lane's and its `pick` (the form's number for this lane's harness, model and tools), so
 *  the same lane sent again after a lost answer names the agent that answer made (409 agent_exists), and a lane picked
 *  again after a refusal makes a new one. Every lane gets the race's task (the run's input) and cap, the same short
 *  instructions (a definition needs instructions or a workflow), its kit (laneKit), and the labels the race view reads. */
export function laneStart(label: string, n: number, lane: LaneChoice, task: string, maxCostUsd: number, kit: LaneKit, pick: number): LaneStart {
  return {
    agent: { id: `race-${label}-${n}-${pick}`, version: 1, name: `Race ${label}, lane ${n}`, instructions: LANE_INSTRUCTIONS, harness: lane.harness, model: lane.model, tools: kit.tools, skills: [] },
    run: { input: { content: task }, max_cost_usd: maxCostUsd, labels: { [RACE_KEY]: label, [LANE_KEY]: String(n), harness: lane.harness, model: lane.model } },
  };
}

/** A new race's label: when it starts (UTC, to the minute) and 48 random bits (a v4 UUID's first 12 hex digits, all
 *  before its version digit), so two races opened in the same minute never share one, and so never one race page. */
export function newRaceLabel(now = new Date(), random: () => string = uuid): string {
  const at = now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  return `${at}-${random().replace(/-/g, "").slice(0, 12)}`;
}

/** What a lane's header says: cost (the run's own once it ended, else the newest timeline page's), tokens, tool calls
 *  (a call and its result are one), failed calls, and seconds on the clock (to its end, or to `now` while it goes). */
export type LaneStats = { cost: Run["cost"] | null; tokens?: string; toolCalls: number; failed: number; seconds: number };

export function laneStats(run: Run, rows: readonly TimelineRow[], pageCost: Run["cost"] | null, now: number): LaneStats {
  const ended = ENDED.has(run.status);
  const cost = ended || !pageCost ? run.cost : pageCost;
  const tools = steps(rows).filter((s) => s.row.kind === "tool_use" || s.row.kind === "tool_result");
  const until = ended && run.ended_at ? Date.parse(run.ended_at) : now;
  return {
    cost,
    tokens: tokensWords(cost),
    toolCalls: tools.length,
    failed: tools.filter((s) => s.row.tool_status === "failed" && s.row.refused !== true).length,
    seconds: Math.max(0, Math.round((until - Date.parse(run.created_at)) / 1000)),
  };
}

/** Makes an agent, or finds it made, and answers its first revision, the one a run of it runs. Its id is already taken
 *  only when an earlier send of this same definition made it (a lane's or a judge's id names its pick), so its version
 *  1 is that send's definition, whatever an edit in the Agents list made current since. */
export async function firstRevision(v2: Pick<Client, "createAgent" | "listRevisions">, agent: Definition & { id: string }): Promise<string> {
  try {
    return (await v2.createAgent({ definition: agent })).revision;
  } catch (e) {
    if (!(e instanceof ClientError && e.code === "agent_exists")) throw e;
  }
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<Client["listRevisions"]>> = await v2.listRevisions(agent.id, cursor);
    const first = page.revisions.find((r) => r.version === 1);
    if (first) return first.revision;
    cursor = page.next_cursor;
  } while (cursor);
  throw new Error(`${agent.id} lists no first revision`);
}
