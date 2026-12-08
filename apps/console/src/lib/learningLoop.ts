// The self-learning loop as the Learning tab tells it: the agent was given its owner's corrections, compiled its job into a workflow, the
// workflow took over (promoted by one check on the inputs of the agent's own runs), and runs got cheaper, with how often
// it handed back. The arithmetic here reads the server's records only (GET .../learning/cost, .../promotions,
// .../loop, .../workflows/{name}/revisions); nothing is simulated and nothing says more than they do.
import { jobsOf, level, timesOf } from "./costPerRun";
import { givenToRuns } from "./learning";
import type { CostRun, LearningCost, LearningLoop, Promotion, Serving } from "./v2";

/** When a job compiles into a workflow (serve learning-setting.ts COMPILE_AFTER_DEFAULT): at this many completed runs
 *  with no workflow yet, unless the agent's definition sets `learning.serve_after` (or `compile_after`, its old name). */
export const COMPILE_AFTER_DEFAULT = 20;
const countIn = (learning: unknown, key: "draft_after" | "serve_after" | "compile_after"): number | undefined => {
  const set = typeof learning === "object" && learning !== null ? (learning as Record<string, unknown>)[key] : undefined;
  return typeof set === "number" && Number.isInteger(set) && set >= 1 ? set : undefined;
};
/** The completed runs after which a workflow's check is due (serve learning-setting.ts serveAfterOf): the definition's
 *  `learning.serve_after`, else `compile_after`, else the default. */
export const serveAfterOf = (learning: unknown): number => countIn(learning, "serve_after") ?? countIn(learning, "compile_after") ?? COMPILE_AFTER_DEFAULT;
/** The completed runs an agent's job compiles at (serve learning-setting.ts draftAfterOf): the definition's opt-in
 *  `learning.draft_after`, else serveAfterOf. */
export const compileAfterOf = (learning: unknown): number => countIn(learning, "draft_after") ?? serveAfterOf(learning);

/** Where `workflow`'s step-down stands (serve learn/step-down.ts, `learning.answer_step_down`), only for an agent that
 *  opted in: its newest fast-answer revision (a record with `step_down`) `checking` while it replays, `serving` once
 *  promoted, `fell_back` once held while the revision it stepped down from still serves. Undefined for none, and for one
 *  that is history: another revision of the workflow (neither it nor the one it stepped down from) promoted since, which
 *  replaces what serves (a later revision being checked, or held at its check, replaces nothing). */
export type StepDown = "checking" | "serving" | "fell_back";
export function stepDownOf(learning: unknown, promotions: readonly Promotion[], workflow: string): StepDown | undefined {
  if (typeof learning !== "object" || learning === null || (learning as { answer_step_down?: unknown }).answer_step_down !== true) return undefined;
  const down = promotions.findLast((one) => one.workflow === workflow && one.step_down !== undefined);
  if (!down?.step_down) return undefined;
  const { from } = down.step_down;
  const at = promotions.findLastIndex((one) => one.workflow === workflow && one.digest === down.digest);
  if (promotions.findLastIndex((one) => one.workflow === workflow && one.digest !== down.digest && one.digest !== from && one.decided === "promote") > at) return undefined;
  const now = promotions[at];
  const fromServes = promotions.findLast((one) => one.workflow === workflow && one.digest === from)?.decided === "promote";
  return now?.decided === "replaying" ? "checking" : now?.decided === "promote" ? "serving" : now?.decided === "hold" && fromServes ? "fell_back" : undefined;
}
/** A takeover's "N times cheaper" needs this many runs after it (serve learning-cost.ts CHEAPER_AFTER_RUNS). */
export const CHEAPER_AFTER = 20;

/** A marker on the cost chart's run axis, from a promotion record: a new revision replaying, promoted or held. */
export type MarkerKind = "revision" | "promote" | "hold";
export type Marker = { kind: MarkerKind; n: number; at: string; workflow: string; digest: string; reason: string; record: Promotion };
export const MARKER_WORDS: Record<MarkerKind, string> = { revision: "New revision", promote: "Promoted", hold: "Held" };
/** One letter per kind, drawn in the marker's flag so a kind is never told by colour alone. */
export const MARKER_LETTER: Record<MarkerKind, string> = { revision: "R", promote: "P", hold: "H" };

/** A promotion record's kind of marker: a replay that started, a new revision; else its decision. */
export const kindOf = (record: Promotion): MarkerKind => (record.decided === "replaying" ? "revision" : record.decided);

/** Each promotion record on the run axis, which numbers the runs that do a job (a replay is never a marker's run). A
 *  promotion stands on the run the server says its revision took over at (`took_over`: the first run it served, the cost
 *  summary's takeover), never one found by time: it is written as a run is
 *  claimed, after the runs queued before it started. One whose run is not in the read (older than its first run, or still
 *  at work) is left out. Any other record stands on the first job (of `runs`, in order) that started at or after it; one
 *  newer than the last job is left out (no run of the axis is its), and so is one older than the first run read. Every
 *  record keeps its own marker, even two of one kind on one run (two workflows held between two runs): the chart stacks
 *  their flags in rows. */
export function markersOf(runs: readonly CostRun[], records: readonly Promotion[]): Marker[] {
  const jobs = jobsOf(runs);
  if (!runs.length || !jobs.length) return [];
  const starts = jobs.map((r) => Date.parse(r.started_at));
  const first = Date.parse(runs[0]!.started_at);
  const out: Marker[] = [];
  for (const record of records) {
    const t = Date.parse(record.at);
    const i = record.decided === "promote"
      ? jobs.findIndex((r) => r.took_over && r.digest === record.digest && (r.workflow ?? record.workflow) === record.workflow)
      : !Number.isFinite(t) || t < first - 1 ? -1 : starts.findIndex((s) => s >= t);
    if (i < 0) continue;
    out.push({ kind: kindOf(record), n: jobs[i]!.n, at: record.at, workflow: record.workflow, digest: record.digest, reason: record.reason, record });
  }
  return out.sort((a, b) => a.n - b.n);
}

/** A run that counts in what a job costs: every run but a replay (a revision run alone on an input before it serves). */
export const counted = (r: CostRun) => r.path !== "replay";

/** How often the workflow handed the run back since it took over: the server's count over every run since (the cost
 *  summary's `hand_backs`), never the latest runs a read lists. `back` counts only the hand-backs the workflow made
 *  itself; `cut`, the runs a restart cut mid-call (handed back too, no judgment of the workflow's). Null before a
 *  takeover or with none since. */
export const handBacksOf = (cost: Pick<LearningCost, "summary"> | null): { ran: number; back: number; cut: number } | null =>
  cost?.summary.hand_backs?.ran ? cost.summary.hand_backs : null;

/** The newest promotion record of one revision (`workflow` at `digest`): what it is now. */
export const recordOf = (records: readonly Promotion[], workflow: string, digest: string | null): Promotion | undefined =>
  digest === null ? undefined : [...records].reverse().find((r) => r.workflow === workflow && r.digest === digest);

/** A revision's standing in words a person reads: Serving (it is the champion: `serving`, the digest the server says
 *  serves), Served (promoted once, a newer one serves now), Held, Replaying, or not decided yet. A held or replaying
 *  revision never stops its champion serving. Stopped when it is the champion but the money rule stopped it
 *  running first (`stopped`, the digest the cost read says `needs_revision`: stoppedOf); no promotion record says so.
 *  `proof`: what a promoted or held revision was decided on (proofOf), said beside its word; a revision serving with no
 *  check input behind it (an owner's approval) is never green. */
export type Standing = { word: "Serving" | "Stopped" | "Served" | "Held" | "Replaying" | "Not decided"; tone: "success" | "warning" | "active" | "muted" | "plain"; proof?: string; text: string };
function standingBase(record: Promotion | undefined, { serving = null, stopped = null }: { serving?: string | null; stopped?: string | null } = {}): Omit<Standing, "text"> {
  if (!record) return { word: "Not decided", tone: "muted" };
  const proof = proofOf(record);
  const said = proof ? { proof } : {};
  if (record.decided === "promote") return record.digest !== serving ? { word: "Served", tone: "muted", ...said } : record.digest === stopped ? { word: "Stopped", tone: "warning", ...said } : { word: "Serving", tone: proven(record) ? "success" : "plain", ...said };
  if (record.decided === "hold") return { word: "Held", tone: "warning", ...said };
  return { word: "Replaying", tone: "active" };
}
/** The standing with its chip text: the word, then " · " and its proof. Every chip of a standing says `text`. */
export function standingOf(...args: Parameters<typeof standingBase>): Standing {
  const base = standingBase(...args);
  return { ...base, text: base.proof ? `${base.word} · ${base.proof}` : base.word };
}

/** The digest of `workflow` the money rule stopped running first (the cost read's `needs_revision`: over its last runs it
 *  cost as much as the agent by hand, or no run by hand has a known cost to hold it to), or null. */
export const stoppedOf = (cost: Pick<LearningCost, "workflows"> | null, workflow: string): string | null =>
  cost?.workflows.find((one) => one.workflow === workflow && one.state === "needs_revision")?.digest ?? null;

/** Why the money rule stopped `workflow` running first, in words after "no longer runs first: " (the cost read's
 *  `reason`). */
const stopWords = (cost: Pick<LearningCost, "workflows"> | null, workflow: string): string =>
  cost?.workflows.find((one) => one.workflow === workflow && one.state === "needs_revision")?.reason === "no_by_hand_cost"
    ? "no run by hand has a known cost to hold it to"
    : "it cost as much as the agent by hand";

/** What a promotion record was decided on, in a few words beside "Promoted" or "Serving": "checked on 18 inputs · 9
 *  alone" (the inputs of the agent's own runs its one check ran on, and how many it answered alone); null for one still
 *  replaying, or one its check ran on no input (nothing to check it on, or a draft that failed its checks: its reason
 *  says). Owner approval of the file is never proof. */
export function proofOf(record: Promotion): string | null {
  const c = record.check;
  if (!c?.n || (record.decided !== "promote" && record.decided !== "hold")) return null;
  return `checked on ${c.n} ${c.n === 1 ? "input" : "inputs"} · ${c.alone ?? 0} alone`;
}

/** Whether a record was decided on evidence: its check ran on at least one input. */
export const proven = (record: Promotion): boolean => (record.check?.n ?? 0) > 0;

const pctOf = (v: number) => `${Math.round(v * 100)}%`;

/** The answer fields a check compared on, in words: "mcc and riskTier". */
const fieldsWords = (on: readonly string[]) => (on.length < 2 ? on.join("") : `${on.slice(0, -1).join(", ")} and ${on.at(-1)}`);

/** A record's numbers in one line: "Checked on 20 inputs of the agent's own runs: 18 answered alone (90%, 70% needed),
 *  16 of those said what the agent said on verdict.decision (89%, 80% needed)", naming the fields its check compared on
 *  (learning.agree_on), or with none "(89%, 80% needed; compared by the fast model)" when its grader compared the
 *  decisions (check.grader), else "(…; compared the whole answer)". A record its check ran on no input says its reason. */
export function replayLine(record: Promotion): string {
  const c = record.check;
  if (!c?.n) return record.reason;
  const alone = c.alone ?? 0;
  const agreed = c.agreed ?? 0;
  // An input whose grader's verdict could not be read counts on neither side: the share is of the ones compared.
  const unread = c.unread ?? 0;
  const compared = alone - unread;
  const of = unread ? `of the ${compared} compared` : "of those";
  const on = c.agree_on?.length ? ` on ${fieldsWords(c.agree_on)}` : "";
  const whole = c.agree_on?.length ? "" : c.grader ? "; compared by the fast model" : "; compared the whole answer";
  return `Checked on ${c.n} ${c.n === 1 ? "input" : "inputs"} of the agent's own runs: ${alone} answered alone (${pctOf(alone / c.n)}, ${pctOf(c.alone_min)} needed), ${agreed} ${of} said what the agent said${on} (${compared ? pctOf(agreed / compared) : "0%"}, ${pctOf(c.agree_min)} needed${whole}${unread ? `; ${unread} unread, counted neither way` : ""})${c.outcomes?.handed_back ? `, ${c.outcomes.handed_back} handed back` : ""}`;
}

/** Where the loop stands, as the story strip says it: each stage's state and its words, and what happens next. */
export type Stage = { key: "corrections" | "compiled" | "took_over" | "cheaper" | "unsure"; title: string; value: string; detail: string; state: "done" | "now" | "later" | "warn" | "watch" };
export function storyOf(input: {
  /** The lines of corrections.md: its owner's corrections, given whole to every later run. */
  corrections: number; runs: number; workflows: { name: string; status: string }[];
  cost: LearningCost | null; promotions: readonly Promotion[]; serving: readonly Serving[]; loop: LearningLoop | null;
  /** Native and CLI runs receive owner corrections; SDK workflows need their backend-owned bridge. */
  execution?: "hosted" | "native" | "sdk" | "cli";
  /** The completed runs its job compiles at (compileAfterOf the definition's `learning`). */
  compileAfter?: number;
  /** The completed runs of the agent's own its check waits for (serveAfterOf): above compileAfter, the first compile
   *  is a draft offered to the agent as a tool until that check. */
  checkAfter?: number;
}): Stage[] {
  const { corrections, runs, workflows, cost, promotions, serving, loop, execution = "hosted", compileAfter = COMPILE_AFTER_DEFAULT, checkAfter = compileAfter } = input;
  const until = `${Math.min(runs, compileAfter)} of ${compileAfter} completed runs`;
  const active = workflows.filter((w) => givenToRuns(w.status));
  const failedCompile = loop?.compiles.find((c) => c.digest === null && (c.draft_errors.length > 0 || c.attempts.length > 0));
  // The newest compile that wrote a workflow the checks passed (a later refused draft says so in the feed).
  const lastCompile = loop?.compiles.find((c) => c.digest !== null);
  const s = cost?.summary;
  const back = handBacksOf(cost);
  const newest = promotions.at(-1);
  // What the newest record's workflow serves: its champion keeps serving while a newer revision replays or after it is held.
  const now = newest ? serving.find((one) => one.workflow === newest.workflow) : undefined;
  const champion = now?.digest ?? null;
  const challenger = now?.replaying ? `revision ${now.replaying.slice(0, 7)} is checked on the inputs of its agent's own runs before it serves` : newest?.decided === "hold" && newest.digest !== champion ? `revision ${newest.digest.slice(0, 7)} was held: ${replayLine(newest)}` : null;
  // The champion the money rule stopped running first (the cost read's needs_revision): no promotion record says so.
  const stopped = champion !== null && newest ? stoppedOf(cost, newest.workflow) === champion : false;
  const stoppedLine = stopped ? `revision ${champion!.slice(0, 7)} no longer runs first: ${stopWords(cost, newest!.workflow)}; the agent takes its runs` : null;
  const servingLine = stoppedLine ? (challenger ? `${stoppedLine}; ${challenger}` : stoppedLine) : champion && challenger ? `revision ${champion.slice(0, 7)} serves; ${challenger}` : null;
  const stages: Stage[] = [];
  stages.push({
    key: "corrections", title: "Corrections", value: corrections === 1 ? "1 correction" : `${corrections} corrections`,
    detail: corrections ? "yours, given whole to every later run" : "none yet: grade a run with a correction, or write one here",
    state: corrections ? "done" : "now",
  });
  if (execution === "native" || execution === "cli") {
    stages.push({ key: "compiled", title: "Learning", value: "Corrections", detail: execution === "cli" ? "Your CLI receives your corrections on later prompts. Workflow learning needs an approved tool connection and is unavailable here." : "Native runs are given your corrections; learned workflows are unavailable.", state: "later" });
    return stages;
  }
  if (active.length || (lastCompile && lastCompile.digest)) {
    const name = active[0]?.name ?? lastCompile?.workflow ?? "a workflow";
    stages.push({ key: "compiled", title: "Compiled", value: name, detail: lastCompile ? `${lastCompile.attempts.length} ${lastCompile.attempts.length === 1 ? "attempt" : "attempts"}` : "a learned workflow", state: "done" });
  } else if (failedCompile) {
    stages.push({ key: "compiled", title: "Compile", value: "Draft failed", detail: `${failedCompile.attempts.length} ${failedCompile.attempts.length === 1 ? "attempt" : "attempts"}, the checks refused it: it tries again on a later run`, state: "warn" });
  } else {
    stages.push({ key: "compiled", title: "Compile", value: "Not yet", detail: execution === "sdk" ? `With workflow learning and backend tool bindings, compilation starts at ${compileAfter} completed runs` : compileAfter < checkAfter ? `${until}: a draft compiles at ${compileAfter} and is offered to the agent as a tool; it is checked once the agent has ${checkAfter} runs of its own` : `${until}: a workflow compiles at ${compileAfter}, then is checked once on those runs' inputs against the agent's own answers`, state: runs ? "now" : "later" });
  }
  if (execution === "sdk") {
    stages.push({ key: "took_over", title: "Use workflow", value: "Backend decides", detail: "Your backend keeps launching each run. The SDK can call accepted workflows through MCP with explicitly bound tools.", state: active.length ? "now" : "later" });
    return stages;
  }
  if (s?.takeover) {
    stages.push({ key: "took_over", title: "Took over", value: `Run ${s.takeover.n}`, detail: servingLine ?? (newest?.check?.n ? replayLine(newest) : newest ? newest.reason : "the first run a learned workflow served"), state: stopped || (newest?.decided === "hold" && !champion) ? "warn" : "done" });
  } else if (newest) {
    if (servingLine) stages.push({ key: "took_over", title: "Take over", value: standingOf(recordOf(promotions, newest.workflow, champion) ?? newest, { serving: champion, stopped: stopped ? champion : null }).word, detail: servingLine, state: stopped ? "warn" : "done" });
    else {
      const st = standingOf(newest, { serving: champion });
      stages.push({ key: "took_over", title: "Take over", value: st.word, detail: newest.decided === "replaying" ? "being checked on the inputs of the agent's own runs before it serves; the agent takes the runs meanwhile" : replayLine(newest), state: newest.decided === "hold" ? "warn" : "now" });
    }
  } else {
    stages.push({ key: "took_over", title: "Take over", value: "Not yet", detail: "a compiled workflow is checked once on the inputs of the agent's own runs, then serves first when it clears the check's bar", state: "later" });
  }
  if (s?.takeover && s.withheld) {
    stages.push({ key: "cheaper", title: "Cheaper", value: "No ratio yet", detail: `${withheldWords(s.withheld)}: ${WITHHELD_NEXT}`, state: "now" });
  } else if (s?.after && s.before) {
    // The after side is the runs the workflow served (alone or handed back), never its replays: said with its count.
    const words = `${level(s.before.mean_usd)} a run by the agent, ${level(s.after.mean_usd)} all-in over the ${s.after.runs === 1 ? "1 run" : `${s.after.runs} runs`} it served since`;
    const ratio = s.times_cheaper;
    // A held revision serves no more: its own check is what the card can say of it. A revision its first check held
    // carries that check on the hold record; one its audits held after it served, on its earlier promotion.
    const held = newest?.decided === "hold" ? (newest.check?.n ? newest.check : promotions.findLast((p) => p.workflow === newest.workflow && p.digest === newest.digest && p.decided === "promote" && p.check?.n)?.check) : undefined;
    if (ratio !== null && ratio > 1) stages.push({ key: "cheaper", title: "Cheaper", ...cheaperClaim(s, ratio, held), state: "done" });
    // times_cheaper is rounded by the server (0.03 reads as 0), so the increase comes from the two means.
    else if (ratio !== null) stages.push({ key: "cheaper", title: "Cheaper", value: ratio < 1 ? (s.before.mean_usd > 0 ? `Not cheaper yet: ${timesOf(s.after.mean_usd / s.before.mean_usd)} the cost` : "Not cheaper yet") : "Same cost", detail: words, state: "now" });
    else stages.push({ key: "cheaper", title: "Cheaper", value: `${s.after.runs} served ${s.after.runs === 1 ? "run" : "runs"} so far`, detail: `${words}; how many times cheaper shows after ${CHEAPER_AFTER} runs`, state: "now" });
  } else if (s?.takeover && s.after_state === "cost_unknown") {
    stages.push({ key: "cheaper", title: "Cheaper", value: "No cost yet", detail: "no served run's cost is known yet", state: "now" });
  } else if (s?.after) {
    // Served runs exist; what is missing is the agent's own priced runs before the takeover to set them against.
    stages.push({ key: "cheaper", title: "Cheaper", value: `${s.after.runs} served ${s.after.runs === 1 ? "run" : "runs"} so far`, detail: `${level(s.after.mean_usd)} all-in over the ${s.after.runs === 1 ? "1 run" : `${s.after.runs} runs`} it served; no priced agent runs before takeover to compare with`, state: "now" });
  } else {
    stages.push({ key: "cheaper", title: "Cheaper", value: "Not yet", detail: "no served runs yet: once a workflow takes over, the all-in cost of the runs it serves against before (replays are checks, not served runs)", state: "later" });
  }
  if (back) {
    // Unsure is the workflow's own hand-backs (`back`): a run a restart cut mid-call is said apart, never as unsure.
    stages.push({ key: "unsure", title: "Unsure", value: `${Math.round((back.back / back.ran) * 100)}% handed back`, detail: `of ${back.ran} runs it ran first${cutWords(back.cut)}`, state: back.back / back.ran > 0.25 ? "warn" : "watch" });
  }
  return stages;
}

/** The served runs a restart cut mid-call (the cost summary's `hand_backs.cut`), after a count: "; 2 cut by a restart",
 *  or nothing with none. */
export const cutWords = (cut: number): string => (cut > 0 ? `; ${cut} cut by a restart` : "");

/** Why the cost summary has no times-cheaper figure (its `withheld`): "3 runs' cost unknown, 1 known only as at most". */
export function withheldWords(w: { unknown: number; at_most: number }): string {
  const runs = (n: number) => `${n} ${n === 1 ? "run's" : "runs'"} cost`;
  if (!w.unknown) return `${runs(w.at_most)} known only as at most`;
  return `${runs(w.unknown)} unknown${w.at_most ? `, ${w.at_most} known only as at most` : ""}`;
}
export const WITHHELD_NEXT = "how many times cheaper shows once every run's cost is known";

/** The tab's cheaper headline over a ratio above 1: "Nx cheaper", in the one format the cost chart says it (timesOf),
 *  and what its check showed. A held revision (`held`, its own check): held, so no agreement is claimed now,
 *  and its check's N of M agreed against the bar. Else, when the serving champion's check cleared (the cost summary's
 *  `replay`): it passed the agreement check, N of the M inputs it answered alone agreeing with the agent against the
 *  bar, and what was served under it. Never "the same accuracy": passing the bar is all it says. Else the ratio alone,
 *  and why agreement is not claimed. */
function cheaperClaim(s: LearningCost["summary"], ratio: number, held?: Promotion["check"]): { value: string; detail: string } {
  const n = timesOf(ratio);
  if (held) return { value: `${n} cheaper`, detail: `agreement not claimed: it was held. Its check: ${held.agreed ?? 0} of ${held.alone ?? 0} agreed (bar ${Math.round(held.agree_min * 100)}%)` };
  const r = s.replay;
  const scored = r ? `workflow ${Math.round(r.workflow_pct)}% vs agent ${Math.round(r.agent_pct)}% on ${r.n} inputs` : "";
  if (r?.cleared) {
    const served = s.hand_backs ? ` · served ${s.hand_backs.ran} ${s.hand_backs.ran === 1 ? "run" : "runs"}, handed back ${s.hand_backs.back}${cutWords(s.hand_backs.cut)}` : "";
    return { value: `${n} cheaper`, detail: `Passed the agreement check: ${r.agreed} of ${r.alone} agreed (bar ${Math.round(r.agree_min * 100)}%)${served}` };
  }
  return { value: `${n} cheaper`, detail: `agreement not claimed: ${r ? `its check was below the bar (${scored})` : "no check yet"}` };
}

