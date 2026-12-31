import { describe, expect, it } from "vitest";
import { applyPage, steps } from "./timeline";
import type { TimelinePage, TimelineRow } from "./v2";
import { recorded } from "@/fixtures";

const row = (id: string, seq: number, summary = id): TimelineRow =>
  ({ created_at: "2026-10-28T19:33:16.118Z", agent_label: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, id, seq, kind: "thinking", summary, text: null, timestamp: "2026-10-28T19:33:16.118Z", tool_name: null });
const page = (rows: TimelineRow[], extra: Partial<TimelinePage> = {}): TimelinePage => ({
  run_id: "r", status: "working", state: "working", rows, drop: [], reset: false, unchanged: false, final: false,
  has_more: false, next_after: 1, cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, ...extra,
});

describe("applyPage", () => {
  it("appends new rows in seq order", () => {
    expect(applyPage([row("a", 1)], page([row("c", 3), row("b", 2)])).map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("never duplicates a row a reconnect sends again; the newer copy wins", () => {
    const out = applyPage([row("a", 1, "old"), row("b", 2)], page([row("a", 1, "new"), row("c", 3)]));
    expect(out.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(out[0].summary).toBe("new");
  });

  it("a reset replaces everything held", () => {
    expect(applyPage([row("a", 1), row("b", 2)], page([row("x", 1)], { reset: true })).map((r) => r.id)).toEqual(["x"]);
  });

  it("drops the rows the server names", () => {
    expect(applyPage([row("a", 1), row("b", 2)], page([], { drop: ["a"] })).map((r) => r.id)).toEqual(["b"]);
  });

  it("a page marked unchanged that still carries rows or drops applies them (nothing it sends is lost)", () => {
    expect(applyPage([row("a", 1)], page([row("b", 2)], { unchanged: true })).map((r) => r.id)).toEqual(["a", "b"]);
    expect(applyPage([row("a", 1), row("b", 2)], page([], { unchanged: true, drop: ["a"] })).map((r) => r.id)).toEqual(["b"]);
  });

  it("an unchanged page changes nothing", () => {
    const held = [row("a", 1)];
    expect(applyPage(held, page([], { unchanged: true }))).toBe(held);
  });
});

// A run's rows told as steps: one per tool use (its result folded in, with how long it took and the file it saved), a
// question asked once, repeated failures said once with how many, the cost so far once, at the end.
describe("steps", () => {
  const r = (seq: number, kind: TimelineRow["kind"], summary: string, at: string, over: Partial<TimelineRow> = {}): TimelineRow =>
    ({ created_at: "2026-10-28T19:33:16.118Z", agent_label: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, id: `r${seq}`, seq, kind, summary, text: null, timestamp: `2026-11-03T16:41:${at}Z`, tool_name: null, ...over });
  const tooled = [
    r(0, "user_message", "You: Check invoice INV-2291 against PO-7781.", "25.551"),
    r(1, "tool_use", "Wrote notes.md", "25.569", { tool_name: "write", tool_use_id: "t1", tool_input_preview: "notes.md" }),
    r(2, "tool_result", "Wrote notes.md: ok", "25.596", { tool_name: "write", tool_use_id: "t1", tool_status: "success", tool_result_preview: "ok" }),
    r(3, "phase", "Saved notes.md", "25.596", { path: "notes.md" }),
    r(4, "tool_use", "Read notes.md", "25.615", { tool_name: "read", tool_use_id: "t2" }),
    r(5, "tool_result", "Read notes.md: ok", "25.627", { tool_name: "read", tool_use_id: "t2", tool_status: "success" }),
    r(6, "final_answer", "## Invoice INV-2291", "25.637", { text: "## Invoice INV-2291\n\n**Verdict:** approve." }),
    r(7, "usage", "Cost so far: $0.0086 over 3 model requests", "25.637"),
  ];
  it("folds each tool's result into its call: one step, its outcome without ': ok', how long it took, the file it saved", () => {
    const s = steps(tooled);
    expect(s.map((x) => [x.row.kind, x.row.summary])).toEqual([
      ["user_message", "You: Check invoice INV-2291 against PO-7781."],
      ["tool_result", "Wrote notes.md"], ["tool_result", "Read notes.md"],
      ["final_answer", "## Invoice INV-2291"], ["usage", "Cost so far: $0.0086 over 3 model requests"],
    ]);
    expect(s[1]).toMatchObject({ ms: 27, saved: "notes.md" });
    expect(s[1]!.detail).toBe("notes.md\n\n→ ok");
    expect(s[2]).toMatchObject({ ms: 12 });
  });
  it("keeps a failed tool's outcome as the server said it, and a call still running as the call", () => {
    const s = steps([r(1, "tool_use", "Fetched example.com", "01.000", { tool_name: "web_fetch", tool_use_id: "a" }), r(2, "tool_result", "Fetched example.com failed: timeout", "04.500", { tool_name: "web_fetch", tool_use_id: "a", tool_status: "failed" }), r(3, "tool_use", "Read a.md", "05.000", { tool_name: "read", tool_use_id: "b" })]);
    expect(s.map((x) => [x.row.kind, x.row.summary, x.row.tool_status ?? null])).toEqual([["tool_result", "Fetched example.com failed: timeout", "failed"], ["tool_use", "Read a.md", null]]);
    expect(s[0]!.ms).toBe(3500);
  });
  it("asks a question once: the ask_person call and its result fold away behind the waiting row", () => {
    const s = steps([
      r(0, "user_message", "You: Check invoice INV-2310.", "26.876"),
      r(1, "tool_use", "Asked you: Which limit applies?", "26.914", { tool_name: "ask_person", tool_use_id: "q" }),
      r(2, "tool_result", "Asked you: Which limit applies?", "26.930", { tool_name: "ask_person", tool_use_id: "q", tool_status: "success" }),
      // The server names a waiting row after the row it stands for: its id plus ":waiting".
      r(3, "waiting", "Waiting for you: Which limit applies?", "26.930", { id: "r2:waiting" }),
      r(4, "usage", "Cost so far: $0.0052 over 1 model request", "26.930"),
    ]);
    expect(s.map((x) => x.row.kind)).toEqual(["user_message", "waiting", "usage"]);
  });
  it("says a failure repeated in a row once, with how many times and until when", () => {
    const err = (seq: number, at: string) => r(seq, "error", "Model request failed: 529 overloaded", at);
    const s = steps([r(0, "user_message", "You: Check invoice INV-2299.", "27.330"), err(1, "27.356"), err(2, "29.375"), err(3, "33.386"), err(4, "41.398"), r(5, "usage", "Cost so far: $0 over 4 model requests", "41.398")]);
    expect(s.map((x) => [x.row.kind, x.times ?? 1])).toEqual([["user_message", 1], ["error", 4], ["usage", 1]]);
    expect(s[1]!.until).toBe("2026-11-03T16:41:41.398Z");
  });
  it("keeps only the last cost so far: each says the run's total until then", () => {
    const s = steps([r(1, "usage", "Cost so far: $0.001 over 1 model request", "01.000"), r(2, "final_answer", "Done.", "02.000"), r(3, "usage", "Cost so far: $0.002 over 2 model requests", "02.000")]);
    expect(s.map((x) => x.row.summary)).toEqual(["Done.", "Cost so far: $0.002 over 2 model requests"]);
  });
});

// A recorded pi run (src/fixtures/timeline.legacy.*): a person reads each action once.
describe("steps, over the recorded run", () => {
  const rowsOf = (name: string) => recorded<TimelinePage>(name).body.rows;
  const told = (s: ReturnType<typeof steps>) => s.filter((x) => x.row.kind === "tool_use" || x.row.kind === "tool_result").map((x) => (x.row.summary ?? "").replace(/:\s*ok$/, ""));
  it("tells the settled run's actions once each", () => {
    const legacy = steps(rowsOf("timeline.legacy.completed"));
    // Every call once, no result row, no "Saved" row, the question folded behind its waiting row.
    expect(legacy.some((x) => x.row.kind === "phase")).toBe(false);
    expect(told(legacy).filter((t) => t.startsWith("Read invoices/inv-"))).toEqual(["Read invoices/inv-1.md", "Read invoices/inv-2.md", "Read invoices/inv-3.md"]);
    expect(legacy.find((x) => (x.row.summary ?? "").startsWith("Wrote totals.md") && x.row.tool_status === "success")?.saved).toBe("totals.md");
  });
});

// A call row carries no status (null): it pairs with its result row.
describe("steps, a call row and its result", () => {
  const r = (seq: number, kind: TimelineRow["kind"], summary: string, at: string, over: Partial<TimelineRow> = {}): TimelineRow =>
    ({ created_at: "2026-10-28T19:33:16.118Z", agent_label: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, id: `r${seq}`, seq, kind, summary, text: null, timestamp: `2026-11-03T16:41:${at}Z`, tool_name: null, ...over });
  it("pairs with its result", () => {
    for (const status of [{ tool_status: null }]) {
      const s = steps([
        r(1, "tool_use", "Read notes.md", "25.615", { tool_name: "read", tool_use_id: "t2", ...status }),
        r(2, "tool_result", "Read notes.md: ok", "25.627", { tool_name: "read", tool_use_id: "t2", tool_status: "success" }),
      ]);
      expect(s.map((x) => [x.row.kind, x.row.summary, x.ms]), JSON.stringify(status)).toEqual([["tool_result", "Read notes.md", 12]]);
    }
  });
});

// The fold keeps each thing with its own call: a saved file with the call whose result it follows, a question's rows
// only behind that question's own waiting row, and a retried failure folded only when it is the same failure.
describe("steps, each fold with its own call", () => {
  const r = (seq: number, kind: TimelineRow["kind"], summary: string, at: string, over: Partial<TimelineRow> = {}): TimelineRow =>
    ({ created_at: "2026-10-28T19:33:16.118Z", agent_label: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, id: `r${seq}`, seq, kind, summary, text: null, timestamp: `2026-11-03T16:41:${at}Z`, tool_name: null, ...over });
  it("credits each saved file to the call whose result it follows, when two calls run before either returns", () => {
    const s = steps([
      r(1, "tool_use", "Wrote a.md", "01.000", { tool_name: "write", tool_use_id: "A" }),
      r(2, "tool_use", "Wrote b.md", "01.100", { tool_name: "write", tool_use_id: "B" }),
      r(3, "tool_result", "Wrote a.md: ok", "02.000", { tool_name: "write", tool_use_id: "A", tool_status: "success" }),
      r(4, "phase", "Saved a.md", "02.000", { path: "a.md" }),
      r(5, "tool_result", "Wrote b.md: ok", "03.000", { tool_name: "write", tool_use_id: "B", tool_status: "success" }),
      r(6, "phase", "Saved b.md", "03.000", { path: "b.md" }),
    ]);
    expect(s.map((x) => [x.row.summary, x.saved])).toEqual([["Wrote a.md", "a.md"], ["Wrote b.md", "b.md"]]);
  });
  it("credits a saved file that names its call to that call, whatever came between", () => {
    const s = steps([r(1, "tool_use", "Built it", "01.000", { tool_name: "offload", tool_use_id: "A" }), r(2, "tool_use", "Wrote b.md", "01.100", { tool_name: "write", tool_use_id: "B" }), r(3, "phase", "Copying", "02.000"), r(4, "phase", "Saved a.png", "02.100", { path: "a.png", tool_use_id: "A" })]);
    expect(s.map((x) => [x.row.summary, x.saved])).toEqual([["Built it", "a.png"], ["Wrote b.md", undefined], ["Copying", undefined]]);
  });
  it("hides a question's rows only behind its own waiting row, so a later ask that failed still shows", () => {
    const s = steps([
      r(1, "tool_use", "Asked you: Which currency?", "01.000", { id: "1:16:0", tool_name: "ask_person", tool_use_id: "q1" }),
      r(2, "tool_result", "Asked you: Which currency?", "01.100", { id: "1:17", tool_name: "ask_person", tool_use_id: "q1", tool_status: "success" }),
      r(3, "waiting", "Waiting for you: Which currency?", "01.100", { id: "1:17:waiting" }),
      r(4, "user_message", "You: EUR", "05.000"),
      r(5, "tool_use", "Asked you: Which rate?", "06.000", { tool_name: "ask_person", tool_use_id: "q2" }),
      r(6, "tool_result", "Asked you: Which rate? interrupted", "07.000", { tool_name: "ask_person", tool_use_id: "q2", tool_status: "failed" }),
    ]);
    expect(s.map((x) => [x.row.kind, x.row.summary])).toEqual([
      ["waiting", "Waiting for you: Which currency?"], ["user_message", "You: EUR"], ["tool_result", "Asked you: Which rate? interrupted"],
    ]);
  });
  it("folds a repeated failure only when its message, its detail and its agent are the same", () => {
    const err = (seq: number, text: string, agent: string | null = null) => r(seq, "error", "Model request failed: 529 overloaded", `0${seq}.000`, { text, agent_label: agent });
    const s = steps([err(1, "529 overloaded: retry 1"), err(2, "529 overloaded: retry 1"), err(3, "529 overloaded: the region is down"), err(4, "529 overloaded: the region is down", "judge")]);
    expect(s.map((x) => [x.row.text, x.row.agent_label ?? null, x.times ?? 1])).toEqual([
      ["529 overloaded: retry 1", null, 2], ["529 overloaded: the region is down", null, 1], ["529 overloaded: the region is down", "judge", 1],
    ]);
  });
});

// A media job's call and its result both carry the job's admission time, and no completion time is recorded: its step
// keeps the call's `media_job` (its meter included) and says no duration. Its charge stays its own row, the one usage.
describe("steps, a media job", () => {
  const r = (seq: number, kind: TimelineRow["kind"], summary: string, at: string, over: Partial<TimelineRow> = {}): TimelineRow =>
    ({ created_at: "2026-10-28T19:33:16.118Z", agent_label: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, id: `r${seq}`, seq, kind, summary, text: null, timestamp: `2026-11-03T16:41:${at}Z`, tool_name: null, ...over });
  const completed: TimelineRow["media_job"] = { index: 1, model: "demo/edit", status: "completed", outputs: 1, meter: "metered", runner_metered_usd: 0.1 };
  const refused: TimelineRow["media_job"] = { index: 2, model: "demo/gone", status: "refused", reason: "model_unserved", meter: "none" };
  // A host in front that bills the run itself sends the figure null.
  const hosted: TimelineRow["media_job"] = { index: 3, model: "demo/edit", status: "completed", outputs: 2, meter: "metered", runner_metered_usd: null };
  const rows = [
    r(1, "tool_use", "Media job on demo/edit", "01.000", { tool_name: "media.run", tool_use_id: "media-a", media_job: completed }),
    r(2, "phase", "Paid fal", "01.000", { tool_name: "fal", tool_use_id: "media-a", usage: { usd: 0.1 } as TimelineRow["usage"] }),
    r(3, "tool_result", "Media job on demo/edit", "01.000", { tool_name: "media.run", tool_use_id: "media-a", tool_status: "success", tool_result_preview: "Completed with 1 output file." }),
    r(4, "tool_use", "Media job on demo/gone", "05.000", { tool_name: "media.run", tool_use_id: "media-b", media_job: refused }),
    r(5, "tool_result", "Media job on demo/gone", "05.000", { tool_name: "media.run", tool_use_id: "media-b", tool_status: "failed", refused: true, tool_result_preview: "Refused." }),
    r(6, "tool_use", "Media job on demo/edit", "06.000", { tool_name: "media.run", tool_use_id: "media-c", media_job: hosted }),
    r(7, "tool_result", "Media job on demo/edit", "06.000", { tool_name: "media.run", tool_use_id: "media-c", tool_status: "success" }),
    r(8, "tool_use", "Read notes.md", "07.000", { tool_name: "read", tool_use_id: "t" }),
    r(9, "tool_result", "Read notes.md: ok", "07.012", { tool_name: "read", tool_use_id: "t", tool_status: "success" }),
  ];
  it("keeps each job's media_job and says no duration, while an ordinary tool keeps its own", () => {
    const s = steps(rows);
    expect(s.map((x) => [x.row.kind, x.row.tool_name, x.row.tool_use_id])).toEqual([
      ["tool_result", "media.run", "media-a"], ["phase", "fal", "media-a"], ["tool_result", "media.run", "media-b"],
      ["tool_result", "media.run", "media-c"], ["tool_result", "read", "t"],
    ]);
    expect(s.map((x) => x.row.media_job)).toEqual([completed, undefined, refused, hosted, undefined]);
    expect(s.map((x) => "ms" in x)).toEqual([false, false, false, false, true]);
    expect(s[4]!.ms).toBe(12);
    expect(s[0]!.detail).toBe("Completed with 1 output file.");
    expect(s[2]!.row.refused).toBe(true);
  });
  it("leaves the charge row the one usage: the job's step carries none", () => {
    const s = steps(rows);
    expect(s.filter((x) => x.row.usage).map((x) => x.row.id)).toEqual(["r2"]);
  });
});

describe("steps, what the server told the model about its computer", () => {
  const server = (id: string, seq: number, summary: string, over: Partial<TimelineRow> = {}): TimelineRow =>
    ({ ...row(id, seq, summary), kind: "phase", origin: "server", ...over });
  it("is no step, while the server's other rows and an unknown phase stay", () => {
    const rows = [
      server("a:note", 1, "AgentRun: This sandbox is configured for no internet access.", { phase: "model_note" }),
      server("b:note", 2, "AgentRun: The folder's last sync did not finish."),
      server("c", 3, "Run by runner a", { phase: "runner_claimed" }),
      server("d", 4, "A later kind of row", { phase: "of_a_later_server" as TimelineRow["phase"] }),
    ];
    expect(steps(rows).map((s) => s.row.id)).toEqual(["b:note", "c", "d"]);
  });
});

describe("question replies", () => {
  it("uses the ask's offsets across rows and stops at a written reply", () => {
    const ask = (id: string, seq: number, first: number): TimelineRow => ({
      ...row(id, seq), kind: "waiting", first, of: 2,
      questions: [{ question: id, multiSelect: false, options: [{ label: "Yes" }, { label: "No" }] }],
    });
    const result = steps([ask("Earlier?", 1, 0), { ...row("words", 2), kind: "user_message" },
      ask("First?", 3, 0), ask("Second?", 4, 1), row("phase", 5),
      { ...row("reply", 6), kind: "user_message", answers: [{ question: 1, picked: ["Yes"] }] }]);
    expect(result.filter(s => s.row.kind === "waiting").map(s => s.questions?.[0].picked)).toEqual([[], [], ["Yes"]]);
  });
});

describe("steps, an unpriced tool's Not metered row", () => {
  const r = (seq: number, kind: TimelineRow["kind"], summary: string, at: string, over: Partial<TimelineRow> = {}): TimelineRow =>
    ({ created_at: "2026-10-28T19:33:16.118Z", agent_label: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, id: `r${seq}`, seq, kind, summary, text: null, timestamp: `2026-11-03T16:41:${at}Z`, tool_name: null, ...over });
  const unmetered = (seq: number, tool: string, call: string, at: string) =>
    r(seq, "phase", `Not metered: ${tool} has no price set, so it is outside the run's cost`, at, { tool_name: tool, tool_use_id: call });
  const call = (seq: number, tool: string, id: string, label: string, at: string) => [
    r(seq, "tool_use", label, at, { tool_name: tool, tool_use_id: id }),
    r(seq + 1, "tool_result", `${label}: ok`, at, { tool_name: tool, tool_use_id: id, tool_status: "success" }),
  ];

  it("shows one line for one call, with the words of today", () => {
    const s = steps([
      ...call(1, "mcp:demo/lookup", "c1", "demo · lookup", "01.000"),
      unmetered(3, "mcp:demo/lookup", "c1", "01.000"),
    ]);
    expect(s.map((x) => [x.row.kind, x.row.summary])).toEqual([
      ["tool_result", "demo · lookup"],
      ["phase", "Not metered: mcp:demo/lookup has no price set, so it is outside the run's cost"],
    ]);
  });

  it("shows three call steps and one Not metered step after the first call for three calls of one tool", () => {
    const s = steps([
      ...call(1, "mcp:demo/lookup", "c1", "demo · lookup 1", "01.000"),
      unmetered(3, "mcp:demo/lookup", "c1", "01.000"),
      ...call(4, "mcp:demo/lookup", "c2", "demo · lookup 2", "02.000"),
      unmetered(6, "mcp:demo/lookup", "c2", "02.000"),
      ...call(7, "mcp:demo/lookup", "c3", "demo · lookup 3", "03.000"),
      unmetered(9, "mcp:demo/lookup", "c3", "03.000"),
    ]);
    expect(s.map((x) => [x.row.kind, x.row.summary])).toEqual([
      ["tool_result", "demo · lookup 1"],
      ["phase", "Not metered: mcp:demo/lookup has no price set, so it is outside the run's cost"],
      ["tool_result", "demo · lookup 2"],
      ["tool_result", "demo · lookup 3"],
    ]);
  });

  it("shows one Not metered line for each of two unpriced tools called in turn twice", () => {
    const s = steps([
      ...call(1, "mcp:demo/alpha", "a1", "demo · alpha 1", "01.000"),
      unmetered(3, "mcp:demo/alpha", "a1", "01.000"),
      ...call(4, "mcp:demo/beta", "b1", "demo · beta 1", "02.000"),
      unmetered(6, "mcp:demo/beta", "b1", "02.000"),
      ...call(7, "mcp:demo/alpha", "a2", "demo · alpha 2", "03.000"),
      unmetered(9, "mcp:demo/alpha", "a2", "03.000"),
      ...call(10, "mcp:demo/beta", "b2", "demo · beta 2", "04.000"),
      unmetered(12, "mcp:demo/beta", "b2", "04.000"),
    ]);
    expect(s.map((x) => [x.row.kind, x.row.summary])).toEqual([
      ["tool_result", "demo · alpha 1"],
      ["phase", "Not metered: mcp:demo/alpha has no price set, so it is outside the run's cost"],
      ["tool_result", "demo · beta 1"],
      ["phase", "Not metered: mcp:demo/beta has no price set, so it is outside the run's cost"],
      ["tool_result", "demo · alpha 2"],
      ["tool_result", "demo · beta 2"],
    ]);
  });

  it("keeps a phase row with usage and other phase rows of the same tool", () => {
    const s = steps([
      ...call(1, "mcp:demo/lookup", "c1", "demo · lookup 1", "01.000"),
      unmetered(3, "mcp:demo/lookup", "c1", "01.000"),
      r(4, "phase", "Paid provider $0.02 for mcp:demo/lookup", "01.000", { tool_name: "mcp:demo/lookup", tool_use_id: "c1", usage: { usd: 0.02, requests: 0 } }),
      r(5, "phase", "Retried mcp:demo/lookup", "01.500", { tool_name: "mcp:demo/lookup", tool_use_id: "c1" }),
      ...call(6, "mcp:demo/lookup", "c2", "demo · lookup 2", "02.000"),
      r(8, "phase", "Paid provider $0.02 for mcp:demo/lookup", "02.000", { tool_name: "mcp:demo/lookup", tool_use_id: "c2", usage: { usd: 0.02, requests: 0 } }),
      r(9, "phase", "Retried mcp:demo/lookup", "02.500", { tool_name: "mcp:demo/lookup", tool_use_id: "c2" }),
    ]);
    expect(s.map((x) => [x.row.kind, x.row.summary])).toEqual([
      ["tool_result", "demo · lookup 1"],
      ["phase", "Not metered: mcp:demo/lookup has no price set, so it is outside the run's cost"],
      ["phase", "Paid provider $0.02 for mcp:demo/lookup"],
      ["phase", "Retried mcp:demo/lookup"],
      ["tool_result", "demo · lookup 2"],
      ["phase", "Paid provider $0.02 for mcp:demo/lookup"],
      ["phase", "Retried mcp:demo/lookup"],
    ]);
  });

  it("leaves a saved file on its call's step and still folds a repeated failure across a left-out Not metered row", () => {
    const s = steps([
      ...call(1, "mcp:demo/export", "c1", "demo · export 1", "01.000"),
      unmetered(3, "mcp:demo/export", "c1", "01.000"),
      ...call(4, "mcp:demo/export", "c2", "demo · export 2", "02.000"),
      unmetered(6, "mcp:demo/export", "c2", "02.000"),
      r(7, "phase", "Saved report.csv", "02.000", { path: "report.csv" }),
      r(8, "error", "Model request failed: 529 overloaded", "03.000", { text: "529" }),
      unmetered(9, "mcp:demo/export", "c2", "03.500"),
      r(10, "error", "Model request failed: 529 overloaded", "04.000", { text: "529" }),
    ]);
    expect(s.map((x) => [x.row.kind, x.row.summary, x.saved ?? null, x.times ?? 1])).toEqual([
      ["tool_result", "demo · export 1", null, 1],
      ["phase", "Not metered: mcp:demo/export has no price set, so it is outside the run's cost", null, 1],
      ["tool_result", "demo · export 2", "report.csv", 1],
      ["error", "Model request failed: 529 overloaded", null, 2],
    ]);
  });
});
