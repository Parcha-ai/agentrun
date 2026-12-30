import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunDetail } from "./RunDetail";
import { messageFeatures, runFixture } from "@/fixtures";
import type { Run, TimelineRow } from "@/lib/v2";

const markup = (run: Run, rows: TimelineRow[], tab: "report" | "timeline") =>
  renderToStaticMarkup(createElement(RunDetail, { run, agentName: "pane-agent", messages: messageFeatures, harnessSteers: true, rows, files: [], actions: {}, onMessage: () => {}, tab }));
const page = (run: Run, rows: TimelineRow[], tab: "report" | "timeline") => markup(run, rows, tab).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

/** The markup of the timeline's foot titled `title` (Timeline's Working: its spinner, then its title's paragraph), from the
 *  start of its block to the title. The badge above says the same words in a span of its own. */
const foot = (html: string, title: string) => {
  const at = html.lastIndexOf(`>${title}</p>`);
  expect(at).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("flex flex-col items-center", at), at);
};

const f = runFixture("run.with-files");
const pane = (state: Run["state"]): Run => ({ ...f.run, status: "working", state, pane: "codex", result: null, ended_at: null }) as Run;

// A pane run (Run.pane) takes its messages in its CLI: the server refuses POST /runs/{id}/messages for it (409
// not_continuable), so the page offers no message box and says where its messages go.
describe("RunDetail, a pane run's messages", () => {
  it("offers no follow-up box, and says to attach in the CLI instead", () => {
    const run = pane("idle");
    const shown = page(run, f.page.rows, "timeline");
    expect(shown).not.toContain("Ask a follow-up");
    expect(shown).not.toContain("Steer the run");
    expect(shown).toContain(`attach with agentrun codex --run ${run.run_id}`);
  });

  it("keeps an older server's retired pane read-only without offering a removed command", () => {
    const run = { ...pane("idle"), pane: "pi" };
    for (const tab of ["timeline", "report"] as const) {
      const shown = page(run, [], tab);
      expect(shown).toContain("no longer supported");
      expect(shown).not.toContain("attach with");
      expect(shown).not.toContain("Ask a follow-up");
    }
  });

  it("says of a session at rest where it goes on, never that it was stopped or that a message goes on with it", () => {
    const rests = { ...pane("idle"), status: "input_required", pending: null } as Run;
    for (const tab of ["timeline", "report"] as const) {
      const shown = page(rests, f.page.rows, tab);
      expect(shown).toContain("Its session goes on once somebody attaches to it in Codex.");
      expect(shown).not.toMatch(/was stopped|Stopped before|Write to it/);
    }
    const retired = page({ ...rests, pane: "pi" } as Run, f.page.rows, "timeline");
    expect(retired).toContain("Its session rests.");
    expect(retired).not.toMatch(/was stopped|Write to it|attach/);
  });

  it.each([
    ["paused at its cap", { state: "waiting", pending: { kind: "budget", cap_usd: 1, said: "Its cap is reached.", at: "2026-11-05T17:09:00Z" } }, "Paused at its spend cap"],
    ["whose turn broke off", { state: "idle", pending: { kind: "stopped", broke_off: true, message: "The model stopped answering." } }, "The model stopped answering."],
    ["whose model login is used up", { state: "idle", pending: { kind: "stopped", reason: "plan_limit_reached", message: "The plan is used up." } }, "The plan is used up."],
  ])("never says that a session rests that needs somebody: one %s", (_, over, why) => {
    const shown = page({ ...pane("idle"), status: "input_required", ...over } as Run, f.page.rows, "report");
    expect(shown).toContain("Needs you");
    expect(shown).toContain(why);
    expect(shown).not.toMatch(/Resting|waits for your next message/);
  });

  it("still offers the box on a run that is no pane", () => {
    expect(page({ ...f.run, status: "completed" } as Run, f.page.rows, "timeline")).toContain("Ask a follow-up");
  });
});

// Between its person's turns (working, idle) a pane starts nothing: its empty timeline and its Report say so, with no
// spinner, never "The run is starting".
describe("RunDetail, a pane run with nothing on its timeline yet", () => {
  it("reads Resting while idle", () => {
    const shown = page(pane("idle"), [], "timeline");
    expect(shown).toContain("Resting");
    expect(shown).toContain("The session waits for you in Codex.");
    expect(shown).toContain("Steps appear here a few seconds after Codex takes them.");
    expect(shown).not.toContain("The run is starting");
  });

  it("reads Working in its CLI mid-turn", () => {
    const shown = page(pane("working"), [], "timeline");
    expect(shown).toContain("Working in Codex");
    expect(shown).not.toContain("The run is starting");
  });

  it("says Resting on the Report tab, not Writing the answer", () => {
    const shown = page(pane("idle"), [], "report");
    expect(shown).toContain("The session waits for your next message in Codex.");
    expect(shown).not.toContain("Writing the answer");
  });

  it("leaves a run that is no pane as it was", () => {
    expect(page({ ...f.run, status: "working", state: "working", result: null, ended_at: null } as Run, [], "timeline")).toContain("The run is starting");
  });
});

// Once its CLI's conversation is on the timeline, the foot below the last step says the same: a pane between turns is not
// working, so no "Working" spinner under its steps.
describe("RunDetail, a pane run with steps on its timeline", () => {
  it("reads Resting below the steps while idle", () => {
    const shown = page(pane("idle"), f.page.rows, "timeline");
    expect(shown).toContain("Resting");
    expect(shown).toContain("The session waits for you in Codex.");
    expect(shown).not.toContain("Steps appear as the agent takes them.");
  });

  it("draws no spinner in the foot while idle, and one mid-turn", () => {
    expect(foot(markup(pane("idle"), f.page.rows, "timeline"), "Resting")).not.toContain("animate-spin");
    expect(foot(markup(pane("working"), f.page.rows, "timeline"), "Working in Codex")).toContain("animate-spin");
  });

  it("reads Working in its CLI below the steps mid-turn", () => {
    const shown = page(pane("working"), f.page.rows, "timeline");
    expect(shown).toContain("Working in Codex");
    expect(shown).toContain("Steps appear here a few seconds after Codex takes them.");
  });

  it("says which CLI the run is a session in, with no a/an to get wrong", () => {
    expect(page(pane("idle"), f.page.rows, "timeline")).toContain("This run is a session in Codex. Send it messages there");
  });

  it("leaves a live run that is no pane as it was", () => {
    const shown = page({ ...f.run, status: "working", state: "working", result: null, ended_at: null } as Run, f.page.rows, "timeline");
    expect(shown).toContain("Steps appear as the agent takes them.");
    expect(shown).not.toContain("Resting");
  });
});

// The Files tab of a pane run reads where its files are when it opens: never on another tab. A folder found is kept for the
// page (not read again on coming back); none found yet (the pane had written nothing) is read again the next time.
describe("a pane run's Files tab", () => {
  const mount = async (answers: (string | null)[], run: Run = pane("idle")) => {
    const { act } = await import("react");
    const { createRoot } = await import("react-dom/client");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let reads = 0;
    const readPaneFolder = async () => answers[Math.min(reads++, answers.length - 1)]!;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(RunDetail, { run, agentName: "pane-agent", messages: messageFeatures, harnessSteers: true, rows: f.page.rows, files: [], actions: {}, onMessage: () => {}, tab: "timeline", readPaneFolder } as never)));
    const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    await settle();
    const tabNamed = (name: string) => [...host.querySelectorAll("button, [role=tab]")].find((b) => b.textContent!.trim().toLowerCase().startsWith(name)) as HTMLElement;
    const open = async (name: string) => { await act(async () => tabNamed(name).click()); await settle(); };
    const says = () => host.textContent!.replace(/\s+/g, " ");
    return { reads: () => reads, open, says, done: () => { act(() => root.unmount()); host.remove(); } };
  };
  const COMMAND = "agentrun fs ls --under agents/pane-agent-2/workspace";

  it("reads the pane's folder once Files opens and keeps it across a switch away and back; another tab reads nothing", async () => {
    const page = await mount(["agents/pane-agent-2/workspace"]);
    expect(page.reads()).toBe(0);
    await page.open("files");
    expect([page.reads(), page.says().includes(COMMAND)]).toEqual([1, true]);
    await page.open("timeline");
    await page.open("files");
    expect([page.reads(), page.says().includes(COMMAND)]).toEqual([1, true]);
    page.done();
  });

  it("still locates a retired pane's files in its agent's folder without offering an attach command", async () => {
    const page = await mount(["agents/pane-agent-2/workspace"], { ...pane("idle"), pane: "agy" });
    await page.open("files");
    expect(page.reads()).toBe(1);
    expect(page.says()).toContain(COMMAND);
    expect(page.says()).not.toContain("attach with");
    page.done();
  });

  it("reads again on the next visit when none was found yet, and names the folder once it holds files", async () => {
    const page = await mount([null, "agents/pane-agent-2/workspace"]);
    await page.open("files");
    expect([page.reads(), page.says().includes(COMMAND), page.says().includes("It works in pane-agent's folder")]).toEqual([1, false, true]);
    await page.open("timeline");
    await page.open("files");
    expect([page.reads(), page.says().includes(COMMAND)]).toEqual([2, true]);
    await page.open("timeline");
    await page.open("files");
    expect(page.reads()).toBe(2);
    page.done();
  });
});
