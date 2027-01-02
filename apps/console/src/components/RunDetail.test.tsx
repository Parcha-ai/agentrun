import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { turnPause } from "@/fixtures/turnPause";
import { CAPS, madeClient, madeTeam } from "@/lib/team.fixture";
import { TeamWall } from "./TeamWall";
import { RunDetail } from "./RunDetail";
import { messageFeatures, runFixture } from "@/fixtures";
import type { Run } from "@/lib/v2";

const page = (run: Run, rows: ReturnType<typeof runFixture>["page"]["rows"]) =>
  renderToStaticMarkup(createElement(RunDetail, { run, agentName: "invoice-checker", messages: messageFeatures, harnessSteers: true, rows, files: [], actions: {}, onMessage: () => {} }))
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const times = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe("RunDetail, imported history", () => {
  const completed: Run = { ...runFixture("run.with-files").run, status: "completed", imported_from: { source: "codex", session: "example" } };

  const startable = (run: Run) => renderToStaticMarkup(
    <RunDetail run={run} canStartAgent agentName="invoice-checker" actions={{}} messages={messageFeatures} harnessSteers rows={[]} files={[]} onMessage={() => {}} />
  );

  it("explains why a completed import takes no message and shows no textbox", () => {
    const shown = startable(completed);
    expect(shown).not.toContain("<textarea");
    expect(shown).toContain("This run was imported from codex: it is history, not run here, so it takes no message. Start a new run of the agent.");
  });

  it("reports an empty answer without suggesting a follow-up", () => {
    const shown = page({ ...completed, result: null }, []);
    expect(shown).toContain("The agent finished without writing an answer.");
    expect(shown).not.toContain("Send a follow-up below");
  });

  it("explains why a failed import takes no message", () => {
    const shown = startable({ ...completed, status: "failed", result: null, imported_from: { source: "pi", session: "example" } });
    expect(shown).toContain("This run was imported from pi: it is history, not run here, so it takes no message. Start a new run of the agent.");
  });
});

// A run waiting on a question (recorded: run.input_required.waiting.1) asks it once: in the banner above, where it's
// answered. The timeline's step for it points there instead of saying it again.
describe("RunDetail, a run waiting on a question", () => {
  const f = runFixture("run.input_required.waiting.1");
  const question = "Which currency are these amounts in: USD or EUR?";

  it("shows the question once, in the banner, and the timeline points to it", () => {
    expect(f.page.rows.some((r) => r.kind === "waiting")).toBe(true);
    const shown = page(f.run, f.page.rows);
    expect(times(shown, question)).toBe(1);
    expect(shown).toContain("Needs you");
    expect(shown).toContain("Asked you the question above.");
  });

  it("asks before its timeline is read, and never says meanwhile that it was stopped", () => {
    const shown = page({ ...f.run, pending: { kind: "question", question, asked_at: "2026-11-04T20:08:05.127Z" } }, []);
    expect(times(shown, question)).toBe(1);
    expect(shown).not.toContain("stopped");
  });

  it("shows every question of one answer in the banner, not the last alone", () => {
    const both = `Which year?\n\n${question}`;
    const shown = page({ ...f.run, pending: { kind: "question", question: both, asked_at: "2026-11-04T20:08:05.127Z" } }, f.page.rows);
    expect(times(shown, "Which year?")).toBe(1);
    expect(times(shown, question)).toBe(1);
  });

  it("says each question of one answer once: the timeline points to the banner for all of them, not for an earlier round's", () => {
    const last = f.page.rows.findLast((r) => r.kind === "waiting")!;
    const waits = (id: string, text: string, round: number) => ({ ...last, id, text, summary: `Waiting for you: ${text}`, round, conversation_id: 1 });
    const rows = [...f.page.rows.filter((r) => r !== last), waits("w0", "Which region?", 3), waits("w1", "Which year?", 7), waits(last.id, question, 7)];
    const shown = page({ ...f.run, pending: { kind: "question", question: `Which year?\n\n${question}`, asked_at: "2026-11-04T20:08:05.127Z" } }, rows);
    expect(times(shown, "Which year?")).toBe(1);
    expect(times(shown, question)).toBe(1);
    expect(times(shown, "Asked you the question above.")).toBe(2);
    expect(times(shown, "Which region?")).toBe(1);
  });

  it("once it's answered, the timeline says the question again: the banner is gone", () => {
    const shown = page({ ...f.run, status: "working", state: "working" }, f.page.rows);
    expect(times(shown, question)).toBe(1);
    expect(shown).not.toContain("Asked you the question above.");
  });
});

// A run paused at its spend cap waits on a raise, not an answer: a message to it is refused (409 budget_reached).
describe("RunDetail, a run paused at its spend cap", () => {
  const f = runFixture("run.input_required.waiting.1");
  // Words with no apostrophe: the page's markup escapes one (&#x27;), and these tests read its text as written.
  const SAID = "Not sent: this run has spent $0.04 of its $0.05 cap, and the next step needs at least $0.11. Raise the cap to at least $0.16 to continue.";
  const paused: Run = { ...f.run, pending: { kind: "budget", cap_usd: 0.05, spent_usd: 0, needs_usd: 0.1024, said: SAID, at: "2026-11-04T20:08:05.127Z" } };
  it("shows the run cap when a turn with a figure reaches the run cap first", () => {
    const run = { ...paused, pending: { ...paused.pending, limit: "run" } } as Run;
    const shown = renderToStaticMarkup(createElement(RunDetail, { run, agentName: "invoice-checker", messages: messageFeatures, harnessSteers: true, rows: f.page.rows, files: [], actions: { onRaiseCap: async () => { throw new Error("unexpected raise during render"); } }, onMessage: () => {} }));
    expect(shown).toContain("Paused at its $0.05 spend cap");
    expect(shown).toContain('aria-label="Raise the cap"');
    expect(shown).not.toContain("It waits for your next message");
    expect(shown).not.toContain("<textarea");
  });

  it("keeps the run cap sentence when archived", () => {
    const shown = page({ ...paused, archived_at: "2026-11-05T09:00:00Z" }, f.page.rows);
    expect(shown).toContain(SAID);
    expect(shown).toContain("Paused at its $0.05 spend cap");
  });

  it("shows the cap's words in the banner and offers no composer: no answer, no follow-up", () => {
    const shown = page(paused, f.page.rows);
    expect(shown).toContain("Paused at its $0.05 spend cap");
    expect(shown).toContain(SAID);
    expect(shown).not.toContain("Answer the question");
    expect(shown).not.toContain("Ask a follow-up");
    // The banner is the cap's, not a question's (the run's header keeps its status, input required).
    expect(shown).not.toContain("Asked you the question above.");
  });
});

// A run paused at what its turn may cost waits on the next message, not on a raise, and its figures are the turn's.
describe("RunDetail, a run paused at what its turn may cost", () => {
  const f = runFixture("run.input_required.waiting.1");
  const paused: Run = { ...f.run, state: "waiting", pending: { ...turnPause, suggested_cap_usd: 0.15 } };
  const markup = (tab: "timeline" | "report", run = paused, messages = messageFeatures) =>
    renderToStaticMarkup(createElement(RunDetail, { run, tab, agentName: "invoice-checker", messages, harnessSteers: true, rows: f.page.rows, files: [], actions: { onRaiseCap: async () => { throw new Error("no raise here"); } }, onMessage: () => {} }));

  it("says so, takes a follow-up and offers no raise from the turn's figures", () => {
    const shown = markup("timeline");
    expect(shown).toContain("Paused at the $0.05 this turn may cost");
    expect(shown).toContain(turnPause.said);
    expect(shown).toContain("It waits for your next message, which goes on.");
    expect(shown).toContain("<textarea");
    expect(shown).not.toContain('aria-label="Raise the cap"');
    expect(shown).not.toContain("Paused at its");
  });

  it.each([
    ["timeline", "archived"],
    ["report", "archived"],
    ["timeline", "without follow-ups"],
    ["report", "without follow-ups"],
  ] as const)("keeps the amounts on %s without inviting a message when %s", (tab, reason) => {
    const archived = reason === "archived";
    const shown = archived
      ? markup(tab, { ...paused, archived_at: "2026-11-05T09:00:00Z" })
      : markup(tab, paused, { ...messageFeatures, follow_up: false });
    expect(times(shown, "It is archived and takes no message.")).toBe(archived ? 1 : 0);
    expect(shown).toContain("Paused at the $0.05 this turn may cost");
    if (tab === "report") expect(shown).toContain("This turn has spent $0.04 of the $0.05 it may cost.");
    expect(shown).not.toContain("<textarea");
    expect(shown).not.toContain("It waits for your next message");
    expect(shown).not.toContain("Send a message");
    expect(shown).not.toContain("Not sent: this turn");
  });

  it("the report names the turn's figure and points at the box below", () => {
    const shown = markup("report");
    expect(shown).toContain(turnPause.said);
    expect(shown).toContain("This turn has spent $0.04 of the $0.05 it may cost. Send a message below to go on.");
    expect(shown).not.toContain("Raise the cap above");
  });
});

// The Report tab of a run with no answer yet says what is true of it: working, waiting on the person, stopped or paused.
// Only a queued or working run reads "Writing the answer"; one that ended says how (the error, the cancel, no answer).
describe("RunDetail's Report tab before an answer", () => {
  const report = (run: Run, rows: ReturnType<typeof runFixture>["page"]["rows"], messages = messageFeatures) =>
    renderToStaticMarkup(createElement(RunDetail, { run, agentName: "invoice-checker", messages, harnessSteers: true, rows, files: [], actions: {}, onMessage: () => {}, tab: "report" }))
      .replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
  const WRITING = "Writing the answer";

  it("a run that asked a question waits for the answer, and points at the box below", () => {
    const f = runFixture("run.input_required.waiting.1");
    const shown = report(f.run, f.page.rows);
    expect(shown).not.toContain(WRITING);
    expect(shown).toContain("Waiting for your answer");
    expect(shown).toContain("The run continues when you reply below.");
  });

  it("where the server takes no answer from here, it says it waits for one, never that a box below takes it", () => {
    const f = runFixture("run.input_required.waiting.1");
    const shown = report(f.run, f.page.rows, { ...messageFeatures, answer: false, follow_up: false, steer: false });
    expect(shown).not.toContain(WRITING);
    expect(shown).toContain("Waiting for your answer");
    expect(shown).toContain("The run continues once the question is answered.");
    expect(shown).not.toContain("reply below");
  });

  it("a budget pause the server sends without its figures (kind only) shows the pause without an amount, and its page still opens", () => {
    for (const [name, state] of [["run.input_required.waiting.1", "waiting"], ["run.input_required.idle.1", "idle"]] as const) {
      const f = runFixture(name);
      const run = { ...f.run, state, pending: { kind: "budget" } } as unknown as Run;
      const shown = report(run, f.page.rows);
      expect(shown, name).toContain("Paused at its spend cap");
      expect(shown, name).toContain("Its spend cap is reached. Raise the cap above to continue.");
      expect(shown, name).not.toMatch(/undefined|NaN/);
      // With a way to raise, the page still opens: no figure to name, so the banner offers no raise of its own.
      const withRaise = renderToStaticMarkup(createElement(RunDetail, { run, agentName: "invoice-checker", messages: messageFeatures, harnessSteers: true, rows: f.page.rows, files: [], actions: { onRaiseCap: async () => { throw new Error("no raise"); } }, onMessage: () => {}, tab: "report" }));
      expect(withRaise, name).not.toMatch(/undefined|NaN/);
    }
  });

  it("a run paused at its spend cap says so, with what it spent of its cap from the served figures, and points at the raise above", () => {
    const f = runFixture("run.input_required.waiting.1");
    const said = "Not sent: this run has spent $0.04 of its $0.05 cap.";
    const paused = { ...f.run, pending: { kind: "budget", cap_usd: 0.05, spent_usd: 0.04, needs_usd: 0.1024, said, at: "2026-11-04T20:08:05.127Z" } } as Run;
    const shown = report(paused, f.page.rows);
    expect(shown).not.toContain(WRITING);
    expect(shown).not.toContain("Waiting for you ");
    expect(shown).toContain("Paused at its spend cap");
    expect(shown).toContain("It has spent $0.04 of its $0.05 cap. Raise the cap above to continue.");
    // A server that sends the cap without the figures: said without them, never a figure it lacks.
    const bare = report({ ...paused, pending: { kind: "budget", cap_usd: 0.05, said, at: "2026-11-04T20:08:05.127Z" } } as Run, f.page.rows);
    expect(bare).toContain("Its $0.05 cap is reached. Raise the cap above to continue.");
    // Refused while steps were still running: what they hold is said beside what it spent, never as spend.
    const holding = report({ ...paused, pending: { kind: "budget", cap_usd: 0.5, spent_usd: 0.03, held_usd: 0.47, needs_usd: 0.1, said, at: "2026-11-04T20:08:05.127Z" } } as Run, f.page.rows);
    expect(holding).toContain("It has spent $0.03 of its $0.50 cap, and holds $0.47 for steps still running. Raise the cap above to continue.");
  });

  it("a question the server names as one (pending.kind question) reads as a question", () => {
    const f = runFixture("run.input_required.waiting.1");
    const shown = report({ ...f.run, pending: { kind: "question", question: "Which currency are these amounts in: USD or EUR?", asked_at: f.run.created_at } }, f.page.rows);
    expect(shown).toContain("Waiting for your answer");
    expect(shown).toContain("The run continues when you reply below.");
  });

  it("a stopped run says it stopped before it wrote an answer, and that a message continues it", () => {
    const f = runFixture("run.input_required.idle.1");
    const shown = report(f.run, f.page.rows);
    expect(shown).not.toContain(WRITING);
    expect(shown).toContain("Stopped before it wrote an answer.");
    expect(shown).toContain("Send a message below to continue it.");
  });

  it("a paused workflow run says it is paused, not writing", () => {
    const f = runFixture("run.cancelled.idle.1");
    const shown = report({ ...f.run, status: "paused", state: "idle", result: null }, f.page.rows);
    expect(shown).not.toContain(WRITING);
    expect(shown).toContain("Waiting to be resumed");
    expect(shown).toContain("No new step starts until it's resumed. The answer appears here when it finishes.");
  });

  it("a failed run shows its error, a cancelled one says so, and a completed one with no answer says it gave none: none says writing", () => {
    const failed = runFixture("run.failed.idle.3");
    const f = report(failed.run, failed.page.rows);
    expect(f).not.toContain(WRITING);
    expect(f).toContain("The run failed");
    expect(f).toContain(failed.run.error!.code);
    const cancelled = runFixture("run.cancelled.idle.1");
    const c = report(cancelled.run, cancelled.page.rows);
    expect(c).not.toContain(WRITING);
    expect(c).toContain("This run was cancelled.");
    const done = runFixture("run.completed.idle.1");
    const d = report({ ...done.run, result: null }, done.page.rows.filter((r) => r.kind !== "final_answer"));
    expect(d).not.toContain(WRITING);
    expect(d).toContain("The agent finished without writing an answer.");
  });

  it("a queued or working run is the one that is writing the answer", () => {
    for (const name of ["run.queued.working.1", "run.working.working.1"]) {
      const f = runFixture(name);
      expect(report(f.run, f.page.rows), name).toContain(WRITING);
    }
  });
});

// A run opened on its Graph tab whose graph is not there (its read was refused): the default tab is open and the tab
// row has a Tab stop, never a blank view no key leaves.
describe("RunDetail, opened on a Graph tab that is not there", () => {
  it("opens the run's default tab, selected and reachable", () => {
    const f = runFixture("run.completed.idle.1");
    const html = renderToStaticMarkup(createElement(RunDetail, { run: f.run, agentName: "invoice-checker", messages: messageFeatures, harnessSteers: true, rows: f.page.rows, files: [], actions: {}, onMessage: () => {}, tab: "graph" }));
    const tabs = html.match(/<button[^>]*role="tab"[^>]*>[^<]*/g) ?? [];
    expect(tabs.some((t) => t.endsWith("Graph"))).toBe(false);
    const open = tabs.filter((t) => t.includes('aria-selected="true"'));
    expect(open.length).toBe(1);
    expect(open[0]).toContain('tabindex="0"');
  });
});

it("shows CLI evidence limits and keeps follow-ups in the source session", () => {
  const f = runFixture("run.input_required.waiting.1");
  const run = { ...f.run, status: "working", state: "working", cli_learning: { runtime: "claude-code-cli", session_id: "source-session", turn_id: "source-turn", model: null, learning_revision: "learned-revision", seed_observed: false, policy_complete: true, evidence_complete: false, usage: null } } as Run;
  const shown = page(run, []);
  expect(shown).toContain("source-session");
  expect(shown).toContain("Reuse not verified");
  expect(shown).toContain("Original CLI");
  expect(shown).not.toContain("Steer the run");
});

// What a run says when nobody stopped it and it cannot go on by itself.
describe("RunDetail, a run that needs somebody", () => {
  const stopped = runFixture("run.input_required.idle.1");
  it.each([
    ["its model key is spent", { pending: { kind: "model_key_spent", said: "The key has no budget left.", at: "2026-11-04T20:08:05Z" } }, "The key has no budget left. It goes on once a message brings a new model key."],
    ["its model login reached its plan's limit", { pending: { kind: "stopped", reason: "plan_limit_reached", message: "The plan is used up." } }, "The plan is used up."],
    ["its turn broke off", { pending: { kind: "stopped", broke_off: true, message: "The model stopped answering." } }, "The model stopped answering."],
  ])("says why, and not that it was stopped: %s", (_, over, why) => {
    const shown = page({ ...stopped.run, ...over } as Run, stopped.page.rows);
    expect(shown).toContain("Needs you");
    expect(shown).toContain(why);
    expect(shown).not.toMatch(/Resting|was stopped|Stopped by/);
  });
  it("says why it failed in its head, over a tab that doesn't", () => {
    const run = { ...stopped.run, status: "failed", state: "idle", pending: null, error: { code: "run_failed", message: "The step has no output.", retryable: false } } as Run;
    const html = renderToStaticMarkup(createElement(RunDetail, { run, agentName: "invoice-checker", messages: messageFeatures, harnessSteers: true, rows: [], files: [], actions: {}, graphView: "the graph" } as never));
    expect(html).toContain("the graph");
    expect(times(html.replace(/<[^>]+>/g, " "), "The step has no output.")).toBe(1);
  });
});

// A run started with on_model_key_spent "wait" takes a message that starts a turn only with a new model key (422
// model_key_required), and the message box sends none: once its turn has ended, a sentence stands in its place.
describe("RunDetail, a run that spends only its caller's model keys", () => {
  const stopped = runFixture("run.input_required.idle.1");
  // The recorded completed runs are workflows', which take no follow-up: an agent's run that completed is made from one.
  const completed = { ...runFixture("run.completed.idle.1").run, kind: "agentic" } as Run;
  const asking = runFixture("run.input_required.waiting.1");
  const ONLY_BY_KEY = "It takes a message only with a new model key. Send it through the API, with model_key.";
  const SPENT = { kind: "model_key_spent", said: "The key has no budget left.", at: "2026-11-04T20:08:05Z" };
  const WAKE = { trigger_id: "t", why: "look again", at: "2099-01-01T09:00:00Z" };
  const keyed = (run: Run, over: object = {}) => ({ ...run, on_model_key_spent: "wait", ...over }) as Run;
  const html = (run: Run, more: object = {}) =>
    renderToStaticMarkup(createElement(RunDetail, { run, agentName: "invoice-checker", messages: messageFeatures, harnessSteers: true, rows: [], files: [], actions: {}, onMessage: () => {}, ...more }));
  const words = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
  const boxed = (markup: string) => markup.includes('id="composer"');

  const RESTS: [string, Run][] = [
    ["its model key is spent", { ...stopped.run, pending: SPENT } as Run],
    ["it was stopped", stopped.run],
    ["it has completed", completed],
  ];

  it.each(RESTS)("says in place of the box how a message reaches it: %s", (_, run) => {
    const shown = html(keyed(run));
    expect(boxed(shown)).toBe(false);
    expect(times(words(shown), ONLY_BY_KEY)).toBe(1);
    // Without the option, the box and no such sentence.
    expect(boxed(html(run))).toBe(true);
    expect(words(html(run))).not.toContain(ONLY_BY_KEY);
  });

  it.each([
    ["a turn is going", { ...stopped.run, status: "working", state: "working", pending: null } as Run],
    ["it is open between turns and holds its key", { ...stopped.run, status: "working", state: "idle", pending: null } as Run],
    ["it is put away with nothing to do and holds its key", { ...stopped.run, status: "working", state: "idle", idle_paused: true, pending: null } as Run],
    ["it is in line", { ...stopped.run, status: "queued", state: "working", pending: null } as Run],
    ["a question is open", asking.run],
    ["an approval is open", { ...asking.run, pending: { kind: "approval", id: "a1", call_id: "c1", tool: "bash", input: {}, asked_at: asking.run.created_at } } as unknown as Run],
  ])("keeps the box while %s", (_, run) => {
    const shown = html(keyed(run));
    expect(boxed(shown)).toBe(true);
    expect(words(shown)).not.toContain(ONLY_BY_KEY);
  });

  it.each(["run.failed.idle.3", "run.cancelled.idle.1"])("says nothing of a message to a run that takes none: %s", (name) => {
    expect(words(html(keyed(runFixture(name).run)))).not.toContain(ONLY_BY_KEY);
  });

  it("says its key is spent, and nothing of a next message", () => {
    const shown = words(html(keyed(stopped.run, { pending: SPENT }), { tab: "report" }));
    expect(shown).toContain("Waiting on its model key The key's budget is spent or it is blocked. ");
    expect(shown).not.toContain("next message");
    expect(shown).toContain("The key has no budget left. It goes on once a message brings a new model key.");
    expect(shown).toContain(ONLY_BY_KEY);
  });

  it.each([
    ["it was stopped", { kind: "stopped" }, "It was stopped. It goes on once a message brings a new model key."],
    ["its lead stopped it", { kind: "stopped", by_team: true }, "Stopped by its lead. It goes on once a message brings a new model key."],
  ])("says how it goes on: %s", (_, pending, why) => {
    const shown = words(html(keyed(stopped.run, { pending })));
    expect(shown).toContain(why);
    expect(shown).not.toContain("Write to it");
  });

  it("points at no box below: not before an answer, not after a turn with none, not after one that broke off", () => {
    const before = words(html(keyed(stopped.run, { result: null }), { tab: "report" }));
    expect(before).toContain("Stopped before it wrote an answer.");
    const none = words(html(keyed(completed, { result: null }), { tab: "report" }));
    expect(none).toContain("The agent finished without writing an answer.");
    const broke = words(html(keyed(stopped.run, { pending: { kind: "stopped", broke_off: true, message: "The model stopped answering." } })));
    expect(broke).toContain("The model stopped answering.");
    for (const shown of [before, none, broke]) expect(shown).not.toMatch(/Send a (message|follow-up)/);
  });

  it("says it on the lead's page, which opens first, but not beside an open worker", () => {
    const lead = (opened: boolean) => words(html(keyed(stopped.run, { pending: SPENT }), { team: { workers: 1, open: true, opened, view: null } }));
    expect(lead(false)).toContain(ONLY_BY_KEY);
    expect(lead(true)).not.toContain(ONLY_BY_KEY);
  });

  const ARCHIVED = "It is archived and takes no message.";
  const AGENT = "Its agent is archived. Unarchive the agent to write to it.";
  const states = [
    ["it has completed", completed],
    ["it was stopped", stopped.run],
    ["it is between turns", { ...stopped.run, status: "working", state: "idle", pending: null } as Run],
    ["a turn is going", { ...stopped.run, status: "working", state: "working", pending: null } as Run],
    ["a question is open", asking.run],
    ["its turn broke off", { ...stopped.run, pending: { kind: "stopped", broke_off: true, message: "The model stopped answering." } } as unknown as Run],
  ] as const;
  describe.each([undefined, "run", "agent", "both"] as const)("archived with %s", (source) => {
    const agent = source === "agent" || source === "both";
    const archive = { archived_at: "2026-11-05T09:00:00Z", ...(source && { archived_with: source }) };
    const link = (markup: string) => {
      const host = document.createElement("div");
      host.innerHTML = markup;
      const links = [...host.querySelectorAll("a")].filter((a) => a.textContent === "Unarchive the agent");
      expect(links.map((a) => a.getAttribute("href"))).toEqual(agent ? ["#/agents/new/runs"] : []);
    };

    it.each(states)("explains why the box is closed when %s", (_, run) => {
      for (const one of [run, keyed(run)]) {
        const shown = html({ ...one, agent_id: "new", ...archive });
        expect(boxed(shown)).toBe(false);
        expect(times(words(shown), agent ? AGENT : ARCHIVED)).toBe(1);
        expect(words(shown)).not.toContain(agent ? ARCHIVED : AGENT);
        link(shown);
        expect(words(shown)).not.toContain(ONLY_BY_KEY);
        expect(words(shown)).not.toMatch(/Write to it|Send a (message|follow-up)|when you reply below/);
        expect(words(html(one))).not.toContain(ARCHIVED);
      }
      expect(boxed(html({ ...run, archived_at: null }))).toBe(true);
    });

    it.each([true, false])("explains the lead's question once with worker open %s", (opened) => {
      const run = { ...asking.run, agent_id: "new", ...archive, pending: { kind: "question" as const, question: "Which year?", asked_at: asking.run.created_at } };
      const { working } = madeTeam();
      const workers = [working];
      const view = <TeamWall lead={run} team={{ workers, starts: [], tasks: new Map(), failed: false, reload: () => {} }}
        v2={madeClient(run, workers)} caps={CAPS} agentName={(id) => id} open={opened ? working.run_id : null} onOpen={() => {}} onChanged={() => {}} />;
      const shown = html(run, { team: { workers: 1, open: true, opened, view } });
      const answer = agent ? "Its agent is archived. Unarchive the agent to answer." : "It is archived. Unarchive it to answer.";
      expect(times(words(shown), answer)).toBe(opened ? 1 : 0);
      expect(times(words(shown), agent ? AGENT : ARCHIVED)).toBe(opened ? 0 : 1);
      link(shown);
    });
  });

  it("explains an archived lead's question while message capabilities load", () => {
    const run = { ...asking.run, archived_at: asking.run.created_at,
      pending: { kind: "question" as const, question: "Which year?", asked_at: asking.run.created_at } };
    const shown = html(run, { messages: { ...messageFeatures, answer: false }, team: { workers: 1, open: true, opened: false, view: null } });
    expect(times(words(shown), ARCHIVED)).toBe(1);
  });

  it.each([false, true])("keeps the question and highlights it only when actionable (archived %s)", (archived) => {
    const host = document.createElement("div");
    host.innerHTML = html({ ...asking.run, archived_at: archived ? asking.run.created_at : null,
      pending: { kind: "question", question: "Which year?", asked_at: asking.run.created_at } });
    const card = host.querySelector('section[aria-label="The agent asks"]')!;
    expect(card.textContent).toContain("Needs you");
    expect(card.textContent).toContain("Which year?");
    expect(card.classList.contains("border")).toBe(true);
    expect(card.classList.contains("bg-warning/5")).toBe(!archived);
    expect(card.classList.contains("border-warning/50")).toBe(!archived);
    expect(!!card.querySelector(".text-warning-text")).toBe(!archived);
  });

  it("says it on the lead's page, also beside its question, but not beside an open worker", () => {
    const lead = (run: Run, opened: boolean) => words(html({ ...run, archived_at: "2026-11-05T09:00:00Z" }, { team: { workers: 1, open: true, opened, view: null } }));
    for (const run of [stopped.run, asking.run]) {
      expect(lead(run, false)).toContain(ARCHIVED);
      expect(lead(run, true)).not.toContain(ARCHIVED);
    }
  });

  it.each(["run.failed.idle.3", "run.cancelled.idle.1"])("says nothing of messages to an archived run that never took more: %s", (name) => {
    expect(words(html({ ...runFixture(name).run, archived_at: "2026-11-05T09:00:00Z" }))).not.toContain(ARCHIVED);
  });

  it("keeps what was written when the turn ends, to read and not to send, and gives the box back with the next turn", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    const sent: string[] = [];
    const show = (run: Run) => act(() => root.render(createElement(RunDetail, { run, agentName: "invoice-checker", messages: messageFeatures, harnessSteers: true, rows: [], files: [], actions: {}, onMessage: (text: string) => { sent.push(text); } })));
    const box = () => host.querySelector<HTMLTextAreaElement>("#composer");
    const send = () => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Send");
    const write = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
      box()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const working = keyed({ ...completed, status: "working", state: "working", ended_at: null } as Run);
    try {
      show(working);
      write("Also check the March invoice.");
      for (const ended of [keyed(completed), keyed({ ...stopped.run, run_id: completed.run_id })]) {
        show(ended);
        expect([box()?.value, box()?.readOnly, send()]).toEqual(["Also check the March invoice.", true, undefined]);
        expect(times(host.textContent ?? "", ONLY_BY_KEY)).toBe(1);
        act(() => { box()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
        expect(sent).toEqual([]);
      }
      show(working);
      expect([box()?.value, box()?.readOnly, send()?.disabled]).toEqual(["Also check the March invoice.", false, false]);
      expect(host.textContent).not.toContain(ONLY_BY_KEY);
      // Archived while it was being written: the same, and unarchived it can be sent.
      show({ ...working, archived_at: "2026-11-05T09:00:00Z" });
      expect([box()?.value, box()?.readOnly, send()]).toEqual(["Also check the March invoice.", true, undefined]);
      expect(times(host.textContent ?? "", ARCHIVED)).toBe(1);
      show(working);
      expect(send()?.disabled).toBe(false);
      // Nothing written: the sentence alone.
      write("");
      show(keyed(completed));
      expect(box()).toBeNull();
      expect(times(host.textContent ?? "", ONLY_BY_KEY)).toBe(1);
    } finally { act(() => root.unmount()); host.remove(); }
  });

  // A page somebody writes on, shown again and again as its run is read anew.
  const writing = (body: (page: {
    show: (run: Run, more?: object) => void; box: () => HTMLTextAreaElement | null; send: () => HTMLButtonElement | undefined;
    write: (text: string) => void; enter: () => void; tab: (name: string) => void; said: () => string; sent: string[];
  }) => void) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
    const sent: string[] = [];
    const box = () => host.querySelector<HTMLTextAreaElement>("#composer");
    const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
    try {
      body({
        sent, box,
        show: (run, more = {}) => act(() => root.render(createElement(RunDetail, { run, agentName: "invoice-checker", messages: messageFeatures, harnessSteers: true, rows: [], files: [], actions: {}, onMessage: (text: string) => { sent.push(text); }, ...more }))),
        send: () => button("Send"),
        write: (text) => act(() => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
          box()!.dispatchEvent(new Event("input", { bubbles: true }));
        }),
        enter: () => act(() => { box()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); }),
        tab: (name) => act(() => { [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent?.startsWith(name))!.click(); }),
        said: () => host.textContent ?? "",
      });
    } finally { act(() => root.unmount()); host.remove(); }
  };
  const atWork = { ...completed, status: "working", state: "working", ended_at: null } as Run;
  const NO_MORE = "This run takes no more messages.";
  const RAISE = "It takes a message again once its cap is raised.";
  const NOT_NOW = "It takes no message now.";
  const WRITTEN = "Also check the March invoice.";
  const failed = { ...completed, status: "failed", error: runFixture("run.failed.idle.3").run.error } as Run;
  const cancelled = { ...completed, status: "cancelled" } as Run;
  const atCap = { ...atWork, status: "input_required", state: "idle", pending: { kind: "budget", cap_usd: 1, spent_usd: 1, at: "2026-11-04T20:08:05Z" } } as Run;

  it("keeps a lead's draft without repeating the archive message on the Team tab", () => {
    writing(({ show, box, write, tab, said }) => {
      const more = { tab: "timeline", team: { workers: 1, open: true, opened: false, view: null } };
      show(atWork, more);
      write(WRITTEN);
      show({ ...atWork, status: "input_required", state: "waiting", archived_at: atWork.created_at, archived_with: "agent",
        pending: { kind: "question", question: "Which year?", asked_at: atWork.created_at } }, more);
      tab("Team");
      expect(times(said(), AGENT)).toBe(1);
      tab("Timeline");
      expect([box()?.value, box()?.readOnly]).toEqual([WRITTEN, true]);
    });
  });

  it.each([atWork, failed])("keeps a $status run's draft read-only while its agent is archived", (run) => {
    writing(({ show, box, send, write, enter, said, sent }) => {
      show(atWork);
      write(WRITTEN);
      show({ ...run, agent_id: "new", archived_at: run.created_at, archived_with: "agent" });
      expect([box()?.value, box()?.readOnly, send()]).toEqual([WRITTEN, true, undefined]);
      enter();
      expect(sent).toEqual([]);
      expect(times(said(), AGENT)).toBe(1);
      expect(box()?.closest("form")?.querySelector("a")?.getAttribute("href")).toBe("#/agents/new/runs");
    });
  });

  it.each([["fails", failed], ["is cancelled", cancelled]])("keeps what was written when the run %s, to read and not to send", (_, ended) => {
    writing(({ show, box, send, write, enter, said, sent }) => {
      show(atWork);
      write(WRITTEN);
      show(ended);
      expect([box()?.value, box()?.readOnly, send()]).toEqual([WRITTEN, true, undefined]);
      expect(times(said(), NO_MORE)).toBe(1);
      enter();
      expect(sent).toEqual([]);
    });
  });

  it.each(["turn", "run"] as const)("explains a read-only draft at the %s limit without follow-ups", (limit) => {
    writing(({ show, box, write, said, tab }) => {
      show(atWork);
      write(WRITTEN);
      show({ ...atCap, state: "waiting", pending: limit === "turn" ? turnPause : { ...atCap.pending, limit } } as Run, { messages: { ...messageFeatures, follow_up: false } });
      tab("Report");
      expect(box()?.readOnly).toBe(true);
      expect(times(said(), limit === "turn" ? NOT_NOW : RAISE)).toBe(1);
      expect(said()).not.toContain(limit === "turn" ? RAISE : NOT_NOW);
      expect(said()).not.toContain("It waits for your next message");
      expect(said()).not.toContain("Send a message below");
    });
  });

  it("keeps what was written when the run pauses at its cap, and sends it with one press once the cap is raised", () => {
    writing(({ show, box, send, write, enter, said, sent }) => {
      show(atWork);
      write(WRITTEN);
      show(atCap);
      expect([box()?.value, box()?.readOnly, send()]).toEqual([WRITTEN, true, undefined]);
      expect(times(said(), RAISE)).toBe(1);
      expect(said()).not.toContain(NO_MORE);
      enter();
      expect(sent).toEqual([]);
      show(atWork);
      expect(said()).not.toContain(RAISE);
      act(() => send()!.click());
      expect(sent).toEqual([WRITTEN]);
    });
  });

  it("keeps what was written when the run fails with a wake to come, and sends it once it is at work again", () => {
    writing(({ show, box, send, write, said, sent }) => {
      const wakes = { ...failed, wake: WAKE };
      show(atWork);
      write(WRITTEN);
      show(wakes);
      expect([box()?.value, box()?.readOnly, send()]).toEqual([WRITTEN, true, undefined]);
      expect(times(said(), NOT_NOW)).toBe(1);
      expect(said()).not.toContain(NO_MORE);
      // Archived, it is served without its wake.
      show({ ...failed, archived_at: "2026-11-05T09:00:00Z" });
      expect(times(said(), ARCHIVED)).toBe(1);
      expect(said()).not.toContain(NOT_NOW);
      expect(said()).not.toContain(NO_MORE);
      show(atWork);
      act(() => send()!.click());
      expect(sent).toEqual([WRITTEN]);
    });
  });

  it("says an archived run paused at its cap is archived, under what was written", () => {
    writing(({ show, box, write, said }) => {
      show(atWork);
      write(WRITTEN);
      show({ ...atCap, archived_at: "2026-11-05T09:00:00Z" });
      expect(box()?.value).toBe(WRITTEN);
      expect(times(said(), ARCHIVED)).toBe(1);
      expect(said()).not.toContain(RAISE);
    });
  });

  it.each([
    ["is paused", { status: "paused" }, NOT_NOW],
    ["completes", { status: "completed", state: "idle" }, NO_MORE],
  ])("keeps what was written when a workflow run %s", (_, over, sentence) => {
    const workflow = { ...atWork, kind: "workflow" } as Run, more = { messages: { ...messageFeatures, steer_workflow_runs: true } };
    writing(({ show, box, send, write, said }) => {
      show(workflow, more);
      write(WRITTEN);
      show({ ...workflow, ...over } as Run, more);
      expect([box()?.value, box()?.readOnly, send()]).toEqual([WRITTEN, true, undefined]);
      expect(times(said(), sentence)).toBe(1);
    });
  });

  it("asks nobody to send again under a box that takes nothing", () => {
    writing(({ show, box, send, write, said }) => {
      show(atWork);
      write(WRITTEN);
      show({ ...atWork, status: "input_required", state: "waiting", pending: { kind: "question", question: "Which year?", asked_at: "2026-11-04T20:08:05Z" } } as Run);
      act(() => send()!.click());
      expect(said()).toContain("Send again if your words still fit.");
      show(failed);
      expect(box()?.value).toBe(WRITTEN);
      expect(said()).not.toContain("Send again");
    });
  });

  it.each([["a worker is open beside it", { opened: true }, {}], ["it asks a question", { opened: false }, { status: "input_required", state: "waiting", pending: { kind: "question", question: "Which year?", asked_at: "2026-11-04T20:08:05Z" } }]])(
    "keeps a lead's text over the Team tab, where nothing of it shows, while %s", (_, team, over) => {
      writing(({ show, box, write, tab, said }) => {
        const lead = { ...atWork, ...over } as Run, more = { tab: "timeline", team: { workers: 1, open: true, view: null, ...team } };
        show(lead, more);
        write(WRITTEN);
        tab("Team");
        expect(box() === null || box()!.closest("[hidden]") !== null).toBe(true);
        expect(said()).not.toContain(NO_MORE);
        tab("Timeline");
        expect([box()?.value, box()?.readOnly, box()?.closest("[hidden]")]).toEqual([WRITTEN, false, null]);
      });
    });

  it.each([["fails", failed], ["is cancelled", cancelled], ["pauses at its cap", atCap]])("shows no box and no sentence where nothing was written and the run %s", (_, ended) => {
    writing(({ show, box, write, said }) => {
      show(atWork);
      write("  ");
      write("");
      show(ended);
      expect(box()).toBeNull();
      for (const sentence of [NO_MORE, RAISE, NOT_NOW]) expect(said()).not.toContain(sentence);
    });
  });

  it("begins another run's page with an empty box", () => {
    writing(({ show, box, write }) => {
      show(atWork);
      write(WRITTEN);
      show({ ...atWork, run_id: "another-run" });
      expect(box()?.value).toBe("");
      write(WRITTEN);
      show({ ...failed, run_id: "a-third-run" });
      expect(box()).toBeNull();
    });
  });

  it("says it beside the wake a resting run sleeps for", () => {
    const shown = html(keyed(completed, { wake: WAKE }));
    expect(boxed(shown)).toBe(false);
    expect(words(shown)).toContain(ONLY_BY_KEY);
    expect(words(shown)).toMatch(/Wakes .*: look again/);
  });

  it("keeps Stop and archive where the box is gone", () => {
    const actions = { onStop: () => {}, onCancel: () => {}, onArchive: () => {} };
    const team = { workers: 1, open: true, opened: false, view: null };
    const buttons = (markup: string) => (markup.match(/<button[^>]*>.*?<\/button>/g) ?? []).map((b) => words(b).trim()).filter((b) => /^(Stop|Stop team|Cancel run|Archive)$/.test(b));
    const shown = html(keyed(stopped.run), { actions, team });
    expect(boxed(shown)).toBe(false);
    expect(words(shown)).toContain(ONLY_BY_KEY);
    expect(buttons(shown)).toEqual(["Stop team", "Cancel run", "Archive"]);
    expect(buttons(shown)).toEqual(buttons(html(stopped.run, { actions, team })));
  });
});
