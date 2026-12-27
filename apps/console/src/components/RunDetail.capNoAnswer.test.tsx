import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunDetail } from "./RunDetail";
import { messageFeatures, runFixture } from "@/fixtures";
import type { Run, TimelineRow } from "@/lib/v2";

const f = runFixture("run.with-files");
const page = (run: Run, rows: TimelineRow[], tab: "report" | "timeline" = "report") =>
  renderToStaticMarkup(createElement(RunDetail, { run, agentName: "invoice-checker", messages: messageFeatures, harnessSteers: true, rows, files: [], actions: {}, onMessage: () => {}, tab }))
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const unanswered = f.page.rows.filter((r) => r.kind !== "final_answer");
const cost = { usd: 0.48, basis: "estimate", cap_usd: 0.5 } as Run["cost"];
const capped = (more: Partial<Run> = {}): Run =>
  ({ ...f.run, status: "completed", error: null, review: null, stopped_for: "budget", budget_refused_calls: 1, cost, result: { ...f.run.result, final_answer: "", output: undefined }, ...more }) as Run;
const SAID = "before it answered";
const NO_ANSWER = "The agent finished without writing an answer.";

// A completed run that wound down for its spend cap and wrote no answer reads like a finished one with an empty report:
// its Report tab says the cap ended it, with the figures the server sent.
describe("RunDetail, a run its spend cap stopped without an answer", () => {
  it("says so on the Report tab, with the cap and what was spent, beside the notice it had", () => {
    const shown = page(capped(), unanswered);
    expect(shown).toContain("This run stopped for its $0.50 spend cap before it answered, having spent about $0.48.");
    expect(shown).toContain(NO_ANSWER);
  });

  it("says it for an answer of blanks, and for a run with no result", () => {
    expect(page(capped({ result: { ...f.run.result!, final_answer: " \n" } } as Partial<Run>), unanswered)).toContain(SAID);
    expect(page(capped({ result: null } as Partial<Run>), unanswered)).toContain(SAID);
  });

  it.each([
    ["an estimate", { ...cost, basis: "estimate" }, "having spent about $0.48."],
    ["a charge", { ...cost, basis: "charge" }, "having spent $0.48."],
    ["an upper bound", { ...cost, upper_bound: true }, "having spent at most $0.48."],
  ])("says what was spent as what it is: %s", (_, sent, words) => {
    expect(page(capped({ cost: sent as Run["cost"] }), unanswered)).toContain(words);
  });

  it.each([
    ["no cap", { usd: 0.48, basis: "estimate" }, "This run stopped for its spend cap before it answered, having spent about $0.48."],
    ["a null cap", { usd: 0.48, basis: "estimate", cap_usd: null }, "This run stopped for its spend cap before it answered, having spent about $0.48."],
    ["no spend", { usd: null, basis: "unpriced", cap_usd: 0.5 }, "This run stopped for its $0.50 spend cap before it answered."],
    ["a spend of zero", { usd: 0, basis: "estimate", cap_usd: 0.5 }, "This run stopped for its $0.50 spend cap before it answered."],
    ["no cost", null, "This run stopped for its spend cap before it answered."],
    ["a cost not sent", undefined, "This run stopped for its spend cap before it answered."],
  ])("leaves out the figure it does not have: %s", (_, sent, sentence) => {
    const shown = page(capped({ cost: sent as Run["cost"] }), unanswered);
    // The whole of what is said before the notice under it: no zero and no "undefined" in it.
    expect(shown.match(/This run stopped.*?(?= The agent finished)/)?.[0]).toBe(sentence);
  });

  // A follow-up the cap cut short: the server sends no final answer for it, and the timeline still holds the first turn's.
  it.each([["null", null], ["blank", " "]])("says it of the last message when only an earlier one was answered: a %s answer", (_, final_answer) => {
    const rows = [...unanswered, { ...f.page.rows.find((r) => r.kind === "final_answer")!, text: "Two invoices match." }, { ...f.page.rows.find((r) => r.kind === "user_message")!, id: "follow-up", text: "And the third?" }];
    const shown = page(capped({ result: { ...f.run.result!, final_answer, output: undefined } } as Partial<Run>), rows);
    expect(shown).toContain("This run stopped for its $0.50 spend cap before it answered the last message, having spent about $0.48.");
  });

  it("says nothing of it when the run answered", () => {
    const shown = page(capped({ result: { ...f.run.result!, final_answer: "Two invoices match." } } as Partial<Run>), f.page.rows);
    expect(shown).toContain("Two invoices match.");
    expect(shown).not.toContain(SAID);
    expect(page(capped({ result: { ...f.run.result!, final_answer: null, output: { matches: 2 } } } as Partial<Run>), unanswered)).not.toContain(SAID);
  });

  it("says nothing of it without the mark: the notice for an empty answer stays alone", () => {
    for (const stopped_for of [null, undefined]) {
      const shown = page(capped({ stopped_for }), unanswered);
      expect(shown).toContain(NO_ANSWER);
      expect(shown).not.toContain(SAID);
    }
  });

  it("says nothing of it while the run works, or on another tab", () => {
    expect(page(capped({ status: "working", state: "working", ended_at: null, result: null } as Partial<Run>), unanswered)).not.toContain(SAID);
    expect(page(capped(), unanswered, "timeline")).not.toContain(SAID);
  });
});
