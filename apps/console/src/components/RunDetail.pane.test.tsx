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
const pane = (cli: NonNullable<Run["pane"]>, state: Run["state"]): Run => ({ ...f.run, status: "working", state, pane: cli, result: null, ended_at: null }) as Run;

// A pane run (Run.pane) takes its messages in its CLI: the server refuses POST /runs/{id}/messages for it (409
// not_continuable), so the page offers no message box and says where its messages go.
describe("RunDetail, a pane run's messages", () => {
  it("offers no follow-up box, and says to attach in the CLI instead", () => {
    const run = pane("claude", "idle");
    const shown = page(run, f.page.rows, "timeline");
    expect(shown).not.toContain("Ask a follow-up");
    expect(shown).not.toContain("Steer the run");
    expect(shown).toContain(`attach with agentrun claude --run ${run.run_id}`);
  });

  it("still offers the box on a run that is no pane", () => {
    expect(page({ ...f.run, status: "completed" } as Run, f.page.rows, "timeline")).toContain("Ask a follow-up");
  });
});

// Between its person's turns (working, idle) a pane starts nothing: its empty timeline and its Report say so, with no
// spinner, never "The run is starting".
describe("RunDetail, a pane run with nothing on its timeline yet", () => {
  it("reads Between turns while idle", () => {
    const shown = page(pane("codex", "idle"), [], "timeline");
    expect(shown).toContain("Between turns");
    expect(shown).toContain("The session waits for you in Codex.");
    expect(shown).not.toContain("The run is starting");
  });

  it("reads Working in its CLI mid-turn", () => {
    const shown = page(pane("pi", "working"), [], "timeline");
    expect(shown).toContain("Working in pi");
    expect(shown).not.toContain("The run is starting");
  });

  it("says an agy pane's steps appear as any pane's do", () => {
    const shown = page(pane("agy", "idle"), [], "timeline");
    expect(shown).toContain("Steps appear here a few seconds after agy takes them.");
    expect(shown).not.toContain("stays in agy");
  });

  it("says Between turns on the Report tab, not Writing the answer", () => {
    const shown = page(pane("claude", "idle"), [], "report");
    expect(shown).toContain("The session waits for your next message in Claude Code.");
    expect(shown).not.toContain("Writing the answer");
  });

  it("leaves a run that is no pane as it was", () => {
    expect(page({ ...f.run, status: "working", state: "working", result: null, ended_at: null } as Run, [], "timeline")).toContain("The run is starting");
  });
});

// Once its CLI's conversation is on the timeline, the foot below the last step says the same: a pane between turns is not
// working, so no "Working" spinner under its steps.
describe("RunDetail, a pane run with steps on its timeline", () => {
  it("reads Between turns below the steps while idle", () => {
    const shown = page(pane("claude", "idle"), f.page.rows, "timeline");
    expect(shown).toContain("Between turns");
    expect(shown).toContain("The session waits for you in Claude Code.");
    expect(shown).not.toContain("Steps appear as the agent takes them.");
  });

  it("draws no spinner in the foot while idle, and one mid-turn", () => {
    expect(foot(markup(pane("claude", "idle"), f.page.rows, "timeline"), "Between turns")).not.toContain("animate-spin");
    expect(foot(markup(pane("claude", "working"), f.page.rows, "timeline"), "Working in Claude Code")).toContain("animate-spin");
  });

  it("reads Working in its CLI below the steps mid-turn", () => {
    const shown = page(pane("agy", "working"), f.page.rows, "timeline");
    expect(shown).toContain("Working in agy");
    expect(shown).toContain("Steps appear here a few seconds after agy takes them.");
  });

  it("says which CLI the run is a session in, with no a/an to get wrong", () => {
    expect(page(pane("agy", "idle"), f.page.rows, "timeline")).toContain("This run is a session in agy. Send it messages there");
  });

  it("leaves a live run that is no pane as it was", () => {
    const shown = page({ ...f.run, status: "working", state: "working", result: null, ended_at: null } as Run, f.page.rows, "timeline");
    expect(shown).toContain("Steps appear as the agent takes them.");
    expect(shown).not.toContain("Between turns");
  });
});

// The Files tab of a pane run reads where its files are once, when it first opens: never on another tab, and not again when
// the person comes back to it.
describe("a pane run's Files tab", () => {
  it("reads the pane's folder once, when Files first opens, keeping it across a switch away and back; another tab reads nothing", async () => {
    const { act } = await import("react");
    const { createRoot } = await import("react-dom/client");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const run = pane("agy", "idle");
    let reads = 0;
    const readPaneFolder = async () => (reads++, "agents/pane-agent-2/workspace");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(RunDetail, { run, agentName: "pane-agent", messages: messageFeatures, harnessSteers: true, rows: f.page.rows, files: [], actions: {}, onMessage: () => {}, tab: "timeline", readPaneFolder } as never)));
    const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await settle();
    expect(reads).toBe(0);
    const tabNamed = (name: string) => [...host.querySelectorAll("button, [role=tab]")].find((b) => b.textContent!.trim().toLowerCase().startsWith(name))!;
    const open = async (name: string) => { await act(async () => (tabNamed(name) as HTMLElement).click()); await settle(); };
    await open("files");
    expect(reads).toBe(1);
    expect(host.textContent!.replace(/\s+/g, " ")).toContain("agentrun fs ls --under agents/pane-agent-2/workspace");
    await open("timeline");
    await open("files");
    expect(reads).toBe(1);
    expect(host.textContent!.replace(/\s+/g, " ")).toContain("agentrun fs ls --under agents/pane-agent-2/workspace");
    act(() => root.unmount());
    host.remove();
  });
});
