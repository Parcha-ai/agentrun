import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunDetail } from "@/components/RunDetail";
import { StatusBadge } from "@/components/StatusBadge";
import { messageFeatures } from "@/fixtures";
import { when } from "@/lib/format";
import { madeRun } from "./team.fixture";
import { keyOnlyWords, listedWords, stateWords } from "./runState";
import type { Run } from "./v2";
import { sleepWords, TEAM_NEWS } from "./wake";
import teamWorkers from "../../../../packages/serve/src/team-workers.ts?raw";

const run = (over: object) => madeRun("one", over as Partial<Run>);
const WAKE = { trigger_id: "t", why: "look again", at: "2099-01-01T09:00:00Z" };
const at = (over: object) => ({ status: "input_required", state: "waiting", pending: over });
// Every way a run can stand, and the word a person reads. A turn that ended is a rest, however it is told to programs.
const ROWS: [string, object, string, string | null][] = [
  ["its turn ended", { status: "completed", state: "idle" }, "Resting", null],
  ["its turn ended, a wake is set", { status: "completed", state: "idle", wake: WAKE }, "Resting", "look again"],
  ["it was stopped", { status: "input_required", state: "idle", pending: { kind: "stopped" } }, "Resting", "It was stopped. Write to it to go on."],
  ["it was interrupted, and holds its wake back", { status: "input_required", state: "idle", pending: { kind: "stopped" }, wake_held: true }, "Resting", "This run was interrupted, so it won't wake by itself. Write to it to go on."],
  ["its model login stopped it", { status: "input_required", state: "idle", pending: { kind: "stopped", reason: "plan_limit_reached", message: "The plan's limit is reached." } }, "Needs you", "The plan's limit is reached."],
  ["its model login stopped it, in no words", { status: "input_required", state: "idle", pending: { kind: "stopped", reason: "plan_limit_reached" } }, "Needs you", "Its model login could not go on."],
  ["its model key is spent", { status: "input_required", state: "idle", pending: { kind: "model_key_spent", said: "The key's budget is spent.", at: "2026-11-18T10:39:00Z" } }, "Needs you", "The key's budget is spent. It goes on once a message brings a new model key."],
  ["its lead stopped it", { status: "input_required", state: "idle", pending: { kind: "stopped", by_team: true } }, "Resting", "Stopped by its lead. Write to it to go on."],
  ["a parked Codex session", { status: "input_required", state: "idle", pane: "codex" }, "Resting", "Its session goes on once somebody attaches to it in Codex."],
  ["between its turns", { status: "working", state: "idle" }, "Resting", null],
  ["at work", { status: "working", state: "working" }, "Working", null],
  ["asks", at({ kind: "question", question: "Which?", asked_at: "2026-11-18T10:39:00Z" }), "Needs you", null],
  ["at its cap", at({ kind: "budget", cap_usd: 1, said: "x", at: "2026-11-18T10:39:00Z" }), "Needs you", null],
  ["its turn broke off", { status: "input_required", state: "idle", pending: { kind: "stopped", broke_off: true, message: "The model stopped answering." } }, "Needs you", "The model stopped answering."],
  ["it failed", { status: "failed", state: "idle", error: { code: "harness_error", message: "The model refused the key." } }, "Needs you", "The model refused the key."],
  ["its turn broke off, and a wake opens it", { status: "input_required", state: "idle", pending: { kind: "stopped", broke_off: true, message: "The model stopped answering" }, wake: WAKE }, "Resting", "Its last turn broke off: The model stopped answering. Wakes "],
  ["it failed, and a wake opens it", { status: "failed", state: "idle", error: { code: "harness_error", message: "The model refused the key." }, wake: WAKE }, "Resting", "Its last turn failed: The model refused the key. Wakes "],
  ["it failed in no words, and a wake opens it", { status: "failed", state: "idle", error: null, wake: WAKE }, "Resting", "Its last turn failed, and gave no reason. Wakes "],
  ["it escalated, whatever wake is named", { status: "failed", state: "idle", error: { code: "escalated", message: "Two owners." }, wake: WAKE }, "Needs you", "Two owners."],
  ["it asks, whatever wake is named", { ...at({ kind: "question", question: "Which?", asked_at: "2026-11-18T10:39:00Z" }), wake: WAKE }, "Needs you", null],
  ["it failed and says nothing", { status: "failed", state: "idle", error: null }, "Needs you", "It failed, and gave no reason."],
  ["to be reviewed", { status: "completed", state: "idle", review: { reason: "Two totals differ." } }, "Needs you", "Two totals differ."],
  ["put away with nothing to do", { status: "working", state: "idle", idle_paused: true }, "Resting", "A message wakes it."],
  ["leading workers, one of which waits for its person", { status: "completed", state: "idle", wake: { trigger_id: "t", why: "Your workers' news.", at: null }, team: { workers: 3, waiting: 1 } }, "Needs you", "One of its workers waits for you."],
  ["leading workers, two of which wait for their person", { status: "completed", state: "idle", team: { workers: 3, waiting: 2 } }, "Needs you", "2 of its workers wait for you."],
  ["at work while a worker waits", { status: "working", state: "working", team: { workers: 3, waiting: 1 } }, "Working", null],
  ["leading workers", { status: "completed", state: "idle", wake: { trigger_id: "t", why: "Your workers' news.", at: null } }, "Resting", "Wakes when a worker has news."],
  ["a workflow somebody paused", { status: "paused", state: "idle", kind: "workflow" }, "Needs you", "It was paused. No new step starts until somebody resumes it."],
  // Nothing wakes a cancelled run, and one in line does not work yet: no other word is true of them.
  ["cancelled", { status: "cancelled", state: "idle" }, "Resting", "It was cancelled."],
  ["in line", { status: "queued", state: "idle" }, "Working", "Waits for a free place."],
  ["its computer starts", { status: "queued", state: "working", computer: { kind: "desktop", state: "starting" } }, "Working", "It hasn't begun yet."],
  ["it has a sandbox and hasn't begun", { status: "queued", state: "working", computer: { kind: "sandbox", state: "starting" } }, "Working", "It hasn't begun yet."],
];

describe("how a run stands, in a person's words", () => {
  it("a stopped list row with a model key wait says what its next message brings", () => {
    const row = run({ status: "input_required", state: "idle", pending: { kind: "stopped" }, on_model_key_spent: "wait" });
    expect(listedWords(row)).toBe("It was stopped. It goes on once a message brings a new model key.");
  });

  it.each(ROWS)("%s", (_, over, word, why) => {
    const one = run({ pending: null, error: null, review: null, wake: null, ...over });
    expect(renderToStaticMarkup(<StatusBadge run={one} />).replace(/<[^>]+>/g, "")).toBe(word);
    if (why === null) expect(stateWords(one)).toBeNull();
    else expect(stateWords(one)).toContain(why);
  });
});

describe("a run that takes no more messages", () => {
  const stopped = { status: "input_required", state: "idle", pending: { kind: "stopped" }, error: null, review: null, wake: null };
  it.each([
    ["a native session", { native: { runtime: "codex" } }],
    ["one in a person's own backend", { sdk: { runtime: "codex-sdk" } }],
    ["one in a person's own CLI", { cli_learning: { runtime: "codex", connection_id: "c1", project: "shop" } }],
  ])("asks nobody to write to it: %s", (_, over) => {
    expect(stateWords(run({ ...stopped, ...over }))).toBe("It was stopped. It takes no more messages.");
    expect(stateWords(run({ ...stopped, ...over, wake_held: true }))).toBe("This run was interrupted, so it won't wake by itself.");
    // Nobody could wake it: the sentence ends after the time, with no blank and no half sentence.
    expect(stateWords(run({ ...stopped, ...over, status: "completed", pending: null, wake_missed: { at: "2026-11-18T10:39:00Z", reason: "wakes_off" } }))).toMatch(/^It couldn't be woken at [^.]+\.$/);
    expect(stateWords(run({ ...stopped, ...over, pending: { kind: "stopped", broke_off: true } }))).toBe("Its turn broke off, and gave no reason.");
    expect(stateWords(run({ ...stopped, ...over, pending: { kind: "stopped", reason: "plan_limit_reached" } }))).toBe("Its model login could not go on.");
  });
});

describe("a lead that missed a wake with a worker's news", () => {
  const at = "2026-11-18T10:39:00Z";
  const lead = { status: "completed", state: "idle", pending: null, error: null, review: null, wake_missed: { at, reason: "wakes_off", workers: ["ada"] } };
  const missed = `It couldn't be woken at ${when(at)} with news of ada.`;
  it("says whose", () => {
    expect(stateWords(run({ ...lead, wake: null }))).toBe(`${missed} Write to it to go on.`);
  });
  it("says it beside a wake that is still to come", () => {
    expect(stateWords(run({ ...lead, wake: WAKE }))).toBe(`${missed} ${sleepWords(WAKE)}`);
  });
});

// A run started with on_model_key_spent "wait" takes a message that starts a turn only with a new model key, which the
// console sends none of: the last column is what stands in place of its message box, none while the box stays.
const ONLY_BY_KEY = "It takes a message only with a new model key. Send it through the API, with model_key.";
const BY_KEY = "It goes on once a message brings a new model key.";
const SPENT = { kind: "model_key_spent", said: "The key's budget is spent.", at: "2026-11-18T10:39:00Z" };
const stoppedAt = (over: object = {}) => ({ status: "input_required", state: "idle", pending: { kind: "stopped" }, ...over });
const KEY_ONLY: [string, object, string, string | null, string | null][] = [
  ["its turn ended", { status: "completed", state: "idle" }, "Resting", null, ONLY_BY_KEY],
  ["between its turns", { status: "working", state: "idle" }, "Resting", null, null],
  ["put away with nothing to do", { status: "working", state: "idle", idle_paused: true }, "Resting", "A message wakes it.", null],
  ["its model key is spent", { status: "input_required", state: "idle", pending: SPENT }, "Needs you", `The key's budget is spent. ${BY_KEY}`, ONLY_BY_KEY],
  ["it was stopped", stoppedAt(), "Resting", `It was stopped. ${BY_KEY}`, ONLY_BY_KEY],
  ["its lead stopped it", stoppedAt({ pending: { kind: "stopped", by_team: true } }), "Resting", `Stopped by its lead. ${BY_KEY}`, ONLY_BY_KEY],
  ["it was interrupted, and holds its wake back", stoppedAt({ wake_held: true }), "Resting", `This run was interrupted, so it won't wake by itself. ${BY_KEY}`, ONLY_BY_KEY],
  ["it rests until a wake", { status: "completed", state: "idle", wake: WAKE }, "Resting", "look again", ONLY_BY_KEY],
  ["its wake was missed", { status: "completed", state: "idle", wake_missed: { at: "2026-11-18T09:00:00Z", reason: "wakes_off" } }, "Needs you", BY_KEY, ONLY_BY_KEY],
  ["at work", { status: "working", state: "working" }, "Working", null, null],
  ["in line", { status: "queued", state: "working" }, "Working", "Waits for a free place.", null],
  ["asks", at({ kind: "question", question: "Which?", asked_at: "2026-11-18T10:39:00Z" }), "Needs you", null, null],
  ["waits for an approval", at({ kind: "approval", id: "a", tool: "bash" }), "Needs you", null, null],
  ["it failed", { status: "failed", state: "idle", error: { code: "harness_error", message: "The model refused the key." } }, "Needs you", "The model refused the key.", null],
  ["cancelled", { status: "cancelled", state: "idle" }, "Resting", "It was cancelled.", null],
];

// An archived run takes no message until it is unarchived, so its sentence asks nobody to write to it.
describe("what an archived run says", () => {
  it.each([
    ["it was stopped", stoppedAt(), "It was stopped."],
    ["its lead stopped it", stoppedAt({ pending: { kind: "stopped", by_team: true } }), "Stopped by its lead."],
    ["it was interrupted, and holds its wake back", stoppedAt({ wake_held: true }), "This run was interrupted, so it won't wake by itself."],
    ["put away with nothing to do", { status: "working", state: "idle", idle_paused: true }, null],
    ["its model key is spent", { status: "input_required", state: "idle", on_model_key_spent: "wait", pending: SPENT }, "The key's budget is spent."],
    ["it was cancelled", { status: "cancelled", state: "idle" }, "It was cancelled."],
  ])("%s", (_, over, why) => {
    const words = (archived_at: string | null) => stateWords(run({ pending: null, error: null, review: null, wake: null, ...over, archived_at }));
    expect(words("2026-11-19T09:00:00Z")).toBe(why);
    if (!("status" in over && over.status === "cancelled")) expect(words(null)).toMatch(/Write to it|A message wakes it|once a message brings/);
  });
});

describe("how a run that spends only its caller's model keys stands", () => {
  it.each(KEY_ONLY)("%s", (_, over, word, why, inPlaceOfBox) => {
    const one = run({ pending: null, error: null, review: null, wake: null, on_model_key_spent: "wait", ...over });
    expect(renderToStaticMarkup(<StatusBadge run={one} />).replace(/<[^>]+>/g, "")).toBe(word);
    if (why === null) expect(stateWords(one)).toBeNull();
    else expect(stateWords(one)).toContain(why);
    expect(keyOnlyWords(one)).toBe(inPlaceOfBox);
    // A run without the option keeps its box.
    expect(keyOnlyWords({ ...one, on_model_key_spent: undefined })).toBeNull();
  });

  it("keeps Stop and archive where the box is gone", () => {
    const one = run({ status: "input_required", state: "idle", pending: { kind: "stopped" }, on_model_key_spent: "wait" });
    const html = renderToStaticMarkup(<RunDetail run={one} agentName="coder" messages={messageFeatures} harnessSteers rows={[]} files={[]}
      actions={{ onStop: () => {}, onArchive: () => {} }} team={{ workers: 1, open: true, opened: false, view: null }} />);
    expect(html).not.toContain('id="composer"');
    expect(html).toContain(ONLY_BY_KEY);
    expect(html).toContain("Stop team");
    expect(html).toMatch(/>\s*(<svg.*?<\/svg>)?\s*Archive</);
  });
});

it("knows a lead's wake by the reason the server writes on it", () => expect(teamWorkers).toContain(`reason: ${JSON.stringify(TEAM_NEWS)}`));
