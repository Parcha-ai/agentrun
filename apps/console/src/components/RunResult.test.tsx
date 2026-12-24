import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunResult, rootAnswer } from "@/components/RunResult";
import type { Run, TimelineRow } from "@/lib/v2";

describe("RunResult", () => {
  it("reads a workflow output's written report as Markdown and keeps the rest as JSON", () => {
    const run = { result: { output: { report_template: "# Batch\n\n| Document | Verdict |\n| --- | --- |\n| a.pdf | valid |\n| b.pdf | invalid |", tally: { valid: 1 } } } } as unknown as Run;
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} />);
    expect(html).toContain("report template");
    expect(html).toContain("<h1");
    expect(html).toContain("The rest of the output");
    expect(html).toContain("&quot;tally&quot;");
  });
  it("draws a workflow's selected output under the report it ends in, and leaves out what repeats the report", () => {
    const report = "# Summary\n\nOne item was counted.";
    const run = { kind: "workflow", status: "completed", result: { final_answer: report, output: { count: 1 } } } as unknown as Run;
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} />);
    expect(html).toContain("<h1");
    expect(html).toContain("Output");
    expect(html).toContain("&quot;count&quot;: 1");
    expect(html.indexOf("Summary")).toBeLessThan(html.indexOf("&quot;count&quot;"));
    // An output that is the report itself, or a field that repeats it, is not drawn a second time.
    const same = { kind: "workflow", status: "completed", result: { final_answer: report, output: report } } as unknown as Run;
    expect(renderToStaticMarkup(<RunResult run={same} rows={[]} />)).not.toContain("workflow-output");
    const field = { kind: "workflow", status: "completed", result: { final_answer: report, output: { report, count: 2 } } } as unknown as Run;
    const fieldHtml = renderToStaticMarkup(<RunResult run={field} rows={[]} />);
    expect(fieldHtml.match(/One item was counted/g)).toHaveLength(1);
    expect(fieldHtml).toContain("&quot;count&quot;: 2");
  });
  it("still draws a workflow's empty output, with or without a report", () => {
    const bare = { kind: "workflow", status: "completed", result: { final_answer: null, output: {} } } as unknown as Run;
    const bareHtml = renderToStaticMarkup(<RunResult run={bare} rows={[]} />);
    expect(bareHtml).toContain("workflow-output");
    expect(bareHtml).toContain(">{}<");
    const reported = { kind: "workflow", status: "completed", result: { final_answer: "# Summary\n\nNothing was counted.", output: {} } } as unknown as Run;
    const reportedHtml = renderToStaticMarkup(<RunResult run={reported} rows={[]} />);
    expect(reportedHtml).toContain("Nothing was counted.");
    expect(reportedHtml).toContain(">{}<");
  });
  it("reads the root's answer from the rows, never a sub-agent's that came after it", () => {
    const run = { kind: "agentic", status: "running", result: null } as unknown as Run;
    const rows = [
      { kind: "final_answer", text: "The run answered first." },
      { kind: "final_answer", text: "A helper's answer.", parent_tool_use_id: "call_1" },
    ] as unknown as TimelineRow[];
    const html = renderToStaticMarkup(<RunResult run={run} rows={rows} />);
    expect(html).toContain("The run answered first.");
    expect(html).not.toContain("A helper");
  });
  it("has no answer when only a helper answered: the helper's is not the root's", () => {
    const run = { kind: "agentic", status: "completed", result: { final_answer: null } } as unknown as Run;
    const rows = [{ kind: "final_answer", text: "A helper's answer.", parent_tool_use_id: "call_1" }] as unknown as TimelineRow[];
    expect(rootAnswer(run, rows)).toBeNull();
    expect(renderToStaticMarkup(<RunResult run={run} rows={rows} />)).not.toContain("A helper");
  });
});

// An agentic run whose agent has an output schema: the Report reads result.output with the schema, never the answer
// text. A string the schema marks `contentMediaType: "text/markdown"` is a Markdown section, at any depth; the rest reads
// as fields. A run whose answer still missed the schema says why, then shows the answer as written.
describe("RunResult, an agentic run with an output schema", () => {
  const SCHEMA = {
    type: "object",
    properties: {
      verdict: { type: "string" },
      report_markdown: { type: "string", title: "Report", contentMediaType: "text/markdown" },
      items: { type: "array", items: { type: "object", properties: { claim: { type: "string" }, note: { type: "string", contentMediaType: "text/markdown" } } } },
      plain: { type: "string" },
    },
  };
  const output = { verdict: "clear", report_markdown: "# Verdict\n\nNo **red flags**.", items: [{ claim: "Acme launched Pulse", note: "Seen on *two* pages." }], plain: "# not a heading" };
  const agentic = (result: Record<string, unknown>) => ({ kind: "agentic", result }) as unknown as Run;

  it("reads result.output with the schema: the Markdown fields as Markdown, the rest as fields, the answer's text never", () => {
    const run = agentic({ output, final_answer: "Words before the block.\n\n```json\n{\"verdict\": \"stale\"}\n```" });
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} schema={SCHEMA} />);
    expect(html).toContain("Report");
    expect(html).toMatch(/<h1[^>]*>Verdict<\/h1>/);
    expect(html).toContain("<strong>red flags</strong>");
    expect(html).toContain("<em>two</em>");
    expect(html).toContain("clear");
    expect(html).toContain("# not a heading");
    expect(html).not.toContain("Words before the block.");
    expect(html).not.toContain("stale");
  });

  it("follows the schema's local $refs: a Markdown field, and a nested object's own, behind a reference", () => {
    const schema = {
      type: "object",
      $defs: { report: { type: "string", title: "Report", contentMediaType: "text/markdown" }, item: { type: "object", properties: { note: { $ref: "#/$defs/report" } } }, text: { type: "string" } },
      properties: {
        report: { $ref: "#/$defs/report" },
        items: { type: "array", items: { $ref: "#/$defs/item" } },
        // Annotations beside a reference are the field's own, over the target's.
        summary: { $ref: "#/$defs/text", title: "Summary", contentMediaType: "text/markdown" },
        // Properties beside a reference add to the target's, never replace them.
        wrapped: { $ref: "#/$defs/item", properties: { extra: { type: "string" } } },
      },
    };
    const run = agentic({ output: { report: "# Verdict\n\nNo **red flags**.", items: [{ note: "Seen on *two* pages." }], summary: "All **clear**.", wrapped: { note: "Also *wrapped*.", extra: "plain" } } });
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} schema={schema} />);
    expect(html).toContain("Report");
    expect(html).toMatch(/<h1[^>]*>Verdict<\/h1>/);
    expect(html).toContain("<em>two</em>");
    expect(html).toContain("Summary");
    expect(html).toContain("<strong>clear</strong>");
    expect(html).toContain("<em>wrapped</em>");
  });

  it("reads an output that is not an object with its schema too: a list of Markdown strings as Markdown", () => {
    const schema = { type: "array", items: { type: "string", contentMediaType: "text/markdown" } };
    const html = renderToStaticMarkup(<RunResult run={agentic({ output: ["# One", "Two **bold**"] })} rows={[]} schema={schema} />);
    expect(html).toMatch(/<h1[^>]*>One<\/h1>/);
    expect(html).toContain("<strong>bold</strong>");
  });

  it("a run whose answer still missed its schema says why, then shows the answer as written", () => {
    const run = agentic({ output: null, output_error: "the answer has no fenced json block", final_answer: "Only prose here." });
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} schema={SCHEMA} />);
    expect(html).toContain("the answer has no fenced json block");
    expect(html).toContain("Only prose here.");
  });
});

// A completed run whose answer the model's output limit cut (result.cut): the answer as the model wrote it, and a line
// under it saying it was cut. Nothing of it is written into the answer.
describe("RunResult, an answer cut at the model's output limit", () => {
  const cut = { reason: "output_limit", output_tokens: 32000, message: "The answer was cut at the model's output limit (32000 tokens)." };
  it("says the answer was cut, under the answer", () => {
    const run = { kind: "agentic", status: "completed", result: { output: null, final_answer: "The report so far: revenue rose 12%, and", cut } } as unknown as Run;
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} />);
    expect(html).toContain("The report so far: revenue rose 12%, and");
    expect(html).toContain("The answer was cut at the model&#x27;s output limit (32000 tokens).");
    expect(html.indexOf("revenue rose")).toBeLessThan(html.indexOf("was cut at"));
  });
  it("says it beside why a cut answer missed the output schema", () => {
    const run = { kind: "agentic", status: "completed", result: { output: null, final_answer: "```json\n{\"verdict\": ", output_error: "no json block", cut } } as unknown as Run;
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} />);
    expect(html).toContain("The answer did not match the output schema");
    expect(html).toContain("was cut at the model");
  });
  it("says it alone when the cut left no text to show", () => {
    const run = { kind: "agentic", status: "completed", result: { output: null, final_answer: "", cut } } as unknown as Run;
    expect(renderToStaticMarkup(<RunResult run={run} rows={[]} />)).toContain("was cut at the model");
  });
  it("says nothing of a cut on an answer that was not cut", () => {
    const run = { kind: "agentic", status: "completed", result: { output: null, final_answer: "Done." } } as unknown as Run;
    expect(renderToStaticMarkup(<RunResult run={run} rows={[]} />)).not.toContain("output limit");
  });
});
