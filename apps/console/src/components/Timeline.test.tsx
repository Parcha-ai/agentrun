import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Timeline } from "@/components/Timeline";
import type { TimelinePage, TimelineRow } from "@/lib/v2";
import { recorded } from "@/fixtures";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const row = (over: Partial<TimelineRow>): TimelineRow => ({
  id: "1", seq: 1, kind: "tool_result", summary: "", text: null, timestamp: "2026-11-01T00:00:00Z", tool_name: null, created_at: "2026-10-28T19:33:16.118Z", agent_label: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, ...over,
});
const html = (r: TimelineRow) => renderToStaticMarkup(<Timeline rows={[r]} live={false} />);

describe("Timeline, a tool result", () => {
  const diagnostic = "<harness>\n[error] Tool bash is not available\n</harness>";
  const mixedBefore = "make: *** No rule to make target\n<harness>\n[error] Command exited with code 2\n</harness>";
  const mixedAfter = `${diagnostic}\nThe tool's own output.\nAnother line.`;
  const partial = "<harness>\n[error] Tool bash is not available";

  it.each([
    ["complete", diagnostic, "[error] Tool bash is not available"],
    ["output before the wrapper", mixedBefore, mixedBefore],
    ["output after the wrapper", mixedAfter, mixedAfter],
    ["partial", partial, partial],
  ])("renders a %s harness preview", (_name, preview, expected) => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const result = row({ tool_name: "bash", tool_status: "failed", summary: "The command failed", tool_result_preview: preview });
    act(() => root!.render(<Timeline rows={[result]} live={false} />));
    act(() => el.querySelector("button")!.click());
    expect(el.querySelector("pre")?.textContent).toBe(expected);
    expect(result.tool_result_preview).toBe(preview);
  });

  it("opens a folded call to its input and unwrapped result", () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const call = row({ id: "call", kind: "tool_use", tool_name: "bash", tool_use_id: "bash1", tool_input_preview: "echo test" });
    const result = row({ id: "result", seq: 2, tool_name: "bash", tool_use_id: "bash1", tool_status: "failed", summary: "The command failed", tool_result_preview: diagnostic });
    act(() => root!.render(<Timeline rows={[call, result]} live={false} />));
    act(() => el.querySelector("button")!.click());
    expect(el.querySelector("pre")?.textContent).toBe("echo test\n\n→ [error] Tool bash is not available");
    expect(result.tool_result_preview).toBe(diagnostic);
  });

  it("reads as failed when the call failed", () => {
    const h = html(row({ tool_name: "fetch", tool_status: "failed", summary: "fetch failed: timeout" }));
    expect(h).toContain("border-destructive");
    expect(h).toMatch(/>Error</);
  });
  it("does not when it succeeded", () => {
    const h = html(row({ tool_name: "fetch", tool_status: "success", summary: "fetch: ok" }));
    expect(h).not.toContain("border-destructive");
    expect(h).not.toMatch(/>Error</);
  });
  it("a call refused before it ran (a deny, a person's, one held for an approval the run ended without) reads Refused in a neutral chip, never the red Error", () => {
    for (const summary of ["Refused: web_fetch example.com/page: Permission denied: web_fetch is set to deny on this server.", "Refused: write deny.md: Not run: the run was stopped while it waited"]) {
      const h = html(row({ tool_name: "web_fetch", tool_status: "failed", refused: true, summary }));
      expect(h).toMatch(/>Refused</);
      expect(h).not.toMatch(/>Error</);
      expect(h).not.toContain("border-destructive");
      expect(h).not.toContain("text-destructive-text");
    }
  });
  // The ways a call does not do its work, as the server marks them: only the one that failed by itself is red.
  const chips = (over: Partial<TimelineRow>) => {
    const h = html(row({ tool_name: "bash", tool_status: "failed", summary: "Ran `make`", ...over }));
    return { words: ["Error", "Refused", "Stopped", "Interrupted"].filter((word) => h.includes(`>${word}<`)), red: /border-destructive|text-destructive/.test(h) };
  };
  // Null is the status of a call the run's end closed.
  it.each(["failed", null] as const)("a call cut off by a stop or a cancel of the run, status %s, reads Stopped in a neutral chip", (tool_status) => {
    expect(chips({ interrupted: true, stopped: true, tool_status })).toEqual({ words: ["Stopped"], red: false });
  });
  it.each(["failed", null] as const)("a stopped or cancelled call's chip, status %s, says so on hover", (tool_status) => {
    const over = { interrupted: true, stopped: true, tool_status } as const;
    expect(html(row({ tool_name: "bash", ...over }))).toContain('title="Cut off before it ended: the run was stopped or cancelled"');
  });
  it.each(["failed", null] as const)("a call cut off with no stop mark, status %s, reads Interrupted in a neutral chip that names no cause", (tool_status) => {
    const over = { interrupted: true, tool_status } as const;
    expect(chips(over)).toEqual({ words: ["Interrupted"], red: false });
    expect(html(row({ tool_name: "bash", ...over }))).toContain('title="Cut off before it ended"');
  });
  it("a cut answer reads Stopped", () => {
    expect(chips({ kind: "final_answer", tool_name: null, tool_status: null, interrupted: true, text: "The first half" })).toEqual({ words: ["Stopped"], red: false });
  });
  it("a denied call reads Refused, only one that failed reads the red Error, and one held for an approval has no chip", () => {
    // Denied by a person (its status is null once the answer shows below it), and refused by a rule.
    expect(chips({ refused: true, tool_status: null })).toEqual({ words: ["Refused"], red: false });
    expect(chips({ refused: true })).toEqual({ words: ["Refused"], red: false });
    expect(chips({})).toEqual({ words: ["Error"], red: true });
    // A call held for an approval has no status either.
    expect(chips({ tool_status: null })).toEqual({ words: [], red: false });
  });
  it.each([
    ["Stopped", true],
    ["Interrupted", undefined],
  ] as const)("a cut call's result folds into its call's step and reads %s", (word, stopped) => {
    const call = row({ id: "call", kind: "tool_use", tool_name: "bash", tool_use_id: "b1", summary: "Ran `make`" });
    const result = row({ id: "result", seq: 2, tool_name: "bash", tool_use_id: "b1", tool_status: "failed", interrupted: true, ...(stopped ? { stopped } : {}), summary: "Ran `make` interrupted" });
    const h = renderToStaticMarkup(<Timeline rows={[call, result]} live={false} />);
    expect(["Error", "Stopped", "Interrupted"].filter((w) => h.includes(`>${w}<`))).toEqual([word]);
  });
  // QA: a script stopped at a refused call read a red Error while every other refused step read Refused. Its row is
  // refused now. Its chip covers both ways a script is refused (before it starts, as a spend cap does, or at a call inside
  // it) and points at its nested rows for which calls ran: it never says that nothing ran, nor that some did.
  it("a codemode script that stopped at a refused call reads Refused in a neutral chip that says it stopped there", () => {
    const h = html(row({ tool_name: "codemode", tool_status: "failed", refused: true, summary: "Refused: codemode: Permission denied: block is set to deny on this server." }));
    expect(h).toMatch(/>Refused</);
    expect(h).not.toMatch(/>Error</);
    expect(h).toContain('title="Refused before it started, or stopped at a refused call: the calls under it say which ran"');
    expect(h).not.toContain("Not run: refused before it ran");
    expect(html(row({ tool_name: "web_fetch", tool_status: "failed", refused: true, summary: "Refused: web_fetch" }))).toContain('title="Not run: refused before it ran"');
  });
});

// QA: a browser step read "run" or "snapshot" above what it did: the browser tool's wire name. It reads as the timeline
// library names the tool (the name a run's tool counts show), and every other tool keeps its own name.
describe("Timeline, a browser step", () => {
  it("is labelled with what the browser tool does, not its wire name", () => {
    const acted = html(row({ kind: "tool_use", tool_name: "run", tool_status: "success", summary: "Opened example.com" }));
    expect(acted).toMatch(/>Open or act on a page in the browser</);
    expect(acted).not.toMatch(/>run</);
    const looked = html(row({ kind: "tool_result", tool_name: "snapshot", tool_status: "success", summary: "Looked at the page structure" }));
    expect(looked).toMatch(/>Look at the page structure</);
    expect(looked).not.toMatch(/>snapshot</);
    expect(html(row({ kind: "tool_use", tool_name: "browser_read", summary: "Read the page" }))).toMatch(/>Read the browser&#x27;s page</);
  });
  it("says the common built-in tools in words", () => {
    expect(html(row({ kind: "tool_use", tool_name: "write", summary: "Wrote notes.md" }))).toMatch(/>Write</);
    expect(html(row({ kind: "tool_use", tool_name: "web_fetch", summary: "Fetched example.com" }))).toMatch(/>Fetch</);
  });
});

describe("Timeline, a decision", () => {
  it("is labelled Decision with its own icon, and opens to its sources and refused questions", () => {
    const text = "Registry https://example.com/coi\nrefused: is_sanctioned";
    const r = row({ id: "decision:d1:0", kind: "decision", summary: "coi (jev): is_coi yes 0.92", agent_label: "coi", text, tool_status: null });
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    act(() => root!.render(<Timeline rows={[r]} live={false} />));
    expect(el.textContent).toContain("Decision");
    expect(el.textContent).toContain("coi (jev): is_coi yes 0.92");
    expect(el.querySelector(".lucide-scale")).not.toBeNull();
    expect(el.querySelector("pre")).toBeNull();
    act(() => el.querySelector("button")!.click());
    expect(el.querySelector("pre")?.textContent).toBe(text);
  });
});

describe("Timeline, a text block", () => {
  it("is labelled Text, with its own icon, never its kind's name", () => {
    const h = html(row({ id: "t1", kind: "text_block", summary: "Let me check the invoice first.", text: "Let me check the invoice first." }));
    expect(h).toMatch(/>Text</);
    expect(h).not.toContain("text_block");
    expect(h).toContain("lucide-message-square-text");
  });
});

// The timeline tells the run as steps: each tool once, with how long it took and what it saved; a failure repeated in a
// row once, with how many times; the question once; the answer's first line as text, never its markdown.
describe("Timeline, the run told as steps", () => {
  const at = (s: string) => `2026-11-03T16:41:${s}Z`;
  const rows: TimelineRow[] = [
    row({ id: "u", seq: 0, kind: "user_message", summary: "You: Check invoice INV-2291.", timestamp: at("25.551") }),
    row({ id: "a", seq: 1, kind: "tool_use", summary: "Wrote notes.md", timestamp: at("25.569"), tool_name: "write", tool_use_id: "t1" }),
    row({ id: "b", seq: 2, kind: "tool_result", summary: "Wrote notes.md: ok", timestamp: at("25.596"), tool_name: "write", tool_use_id: "t1", tool_status: "success" }),
    row({ id: "c", seq: 3, kind: "phase", summary: "Saved notes.md", timestamp: at("25.596"), path: "notes.md" }),
    row({ id: "d", seq: 4, kind: "final_answer", summary: "## Invoice INV-2291", text: "## Invoice INV-2291\n\nApprove.", timestamp: at("25.637") }),
  ];
  const h = () => renderToStaticMarkup(<Timeline rows={rows} live={false} />);
  it("shows each tool once, with how long it took and the file it saved", () => {
    expect(h().match(/Wrote notes\.md/g)).toHaveLength(1);
    expect(h()).not.toContain(": ok");
    expect(h()).toContain("27 ms");
    expect(h()).toContain("saved notes.md");
    expect(h()).not.toContain("Phase");
  });
  it("shows the answer's first line as text, never its markdown", () => {
    // The recorded answer has more than its first line: the row says so.
    expect(h()).toContain(">Invoice INV-2291…<");
    expect(h()).not.toContain("## Invoice");
  });
  it("says a failure repeated in a row once, with how many times", () => {
    const err = (id: string, seq: number, s: string) => row({ id, seq, kind: "error", summary: "Model request failed: 529 overloaded", timestamp: at(s) });
    const out = renderToStaticMarkup(<Timeline rows={[err("e1", 1, "27.356"), err("e2", 2, "29.375"), err("e3", 3, "33.386"), err("e4", 4, "41.398")]} live={false} />);
    expect(out.match(/Model request failed/g)).toHaveLength(1);
    expect(out).toContain("4 times over 14.0 s");
  });
  it("asks the question once", () => {
    const out = renderToStaticMarkup(<Timeline live={false} rows={[
      row({ id: "q1", seq: 1, kind: "tool_use", summary: "Asked you: Which limit applies?", tool_name: "ask_person", tool_use_id: "q" }),
      row({ id: "q2", seq: 2, kind: "tool_result", summary: "Asked you: Which limit applies?", tool_name: "ask_person", tool_use_id: "q", tool_status: "success" }),
      row({ id: "q2:waiting", seq: 3, kind: "waiting", summary: "Waiting for you: Which limit applies?" }),
    ]} />);
    expect(out.match(/Which limit applies\?/g)).toHaveLength(1);
  });
});

// A recorded pi run (src/fixtures/timeline.legacy.*), drawn as the run page draws it.
describe("Timeline, the recorded run", () => {
  const rowsOf = (name: string) => recorded<TimelinePage>(name).body.rows;
  const all = (r: TimelineRow[]) => renderToStaticMarkup(<Timeline rows={r} live={false} fold={100} />);
  it("draws each read once, and the question once", () => {
    for (const name of ["timeline.legacy.completed"]) {
      const h = all(rowsOf(name));
      expect(h.match(/Read invoices\/inv-2\.md/g), name).toHaveLength(1);
      expect(h.match(/The invoices carry no currency/g), name).toHaveLength(1);
    }
  });
});

describe("Timeline question choices", () => {
  const format = { question: "Which format?", multiSelect: false, options: [{ label: "PDF" }, { label: "CSV" }] };
  const ask = row({ kind: "waiting", summary: "Waiting for you: Which format?", questions: [format], first: 0, of: 1 });
  const reply = row({ id: "2", seq: 2, kind: "user_message", summary: "CSV", answers: [{ question: 0, picked: ["CSV"] }] });
  function show(rows: TimelineRow[], shared = false) {
    const el = document.createElement("div");
    el.innerHTML = renderToStaticMarkup(<Timeline rows={rows} live={false} shared={shared} />);
    return el;
  }

  it("shows the offered choices and marks only the picked one in words", () => {
    const el = show([{ ...ask, summary: "Waiting for you: Which format? [PDF, CSV]", text: "Which format? [PDF, CSV]" }, reply]);
    expect(el.textContent).toContain("Which format?");
    expect(el.textContent).not.toContain("[PDF, CSV]");
    expect([...el.querySelectorAll("ul li")].map(item => item.textContent)).toEqual(["PDF", "CSVPicked"]);
    expect(el.querySelector("button ul, ul button, ul input")).toBeNull();
  });

  it("draws the repeated question once and matches picks by their original places", () => {
    const plain = { question: "  Which format? ", multiSelect: false };
    const other = { ...format, question: "Which backup?" };
    const el = show([{ ...ask, questions: [plain, format, other], of: 3 },
      { ...reply, answers: [{ question: 1, picked: ["CSV"] }, { question: 2, picked: ["PDF"] }] }]);
    expect(el.textContent?.match(/Which format\?/g)).toHaveLength(1);
    expect([...el.querySelectorAll("ul")].map(list => list.textContent)).toEqual(["PDFCSVPicked", "PDFPickedCSV"]);
  });

  it("keeps two sets of choices with identical wording", () => {
    const el = show([{ ...ask, questions: [format, format], of: 2 }, reply]);
    expect([...el.querySelectorAll("ul")].map(list => list.textContent)).toEqual(["PDFCSVPicked", "PDFCSV"]);
  });

  it("groups several questions and multiple picks", () => {
    const extras = { question: "Which extras?", multiSelect: true, options: [{ label: "Index" }, { label: "Notes" }, { label: "Map" }] };
    const el = show([{ ...ask, of: 2, questions: [format, extras] },
      { ...reply, answers: [{ question: 1, picked: ["Index", "Map"] }, ...reply.answers!] }]);
    const lists = [...el.querySelectorAll("ul")];
    expect(lists.map(list => list.getAttribute("aria-label"))).toEqual(["Which format?", "Which extras?"]);
    expect([...lists[1].children].map(item => item.textContent)).toEqual(["IndexPicked", "Notes", "MapPicked"]);
  });

  it("keeps a question without choices unchanged", () => {
    const plain = { ...ask, questions: [{ question: format.question, multiSelect: false }] };
    expect(html(plain)).toBe(html({ ...plain, questions: undefined }));
  });

  it("never infers a pick from a written answer matching a label", () => {
    const el = show([ask, { ...reply, answers: [{ question: 0, text: "CSV" }] }]);
    expect(el.querySelector("ul")?.textContent).toContain("CSV");
    expect(el.textContent).toContain("CSV");
    expect(el.textContent).not.toContain("Picked");
  });

  it("leaves the public timeline unchanged even with structured data", () => {
    const el = show([ask, reply], true);
    expect(el.innerHTML).toBe(show([{ ...ask, questions: undefined }, reply], true).innerHTML);
    expect(el.textContent).not.toMatch(/PDF|Picked/);
  });

  it("never draws a question twice when its call row carries the question words", () => {
    const call = row({ id: "c1", seq: 1, kind: "tool_use", tool_name: "ask_person", tool_use_id: "u1", summary: "Asked you: Which format?", questions: [format] });
    const result = row({ id: "r1", seq: 2, kind: "tool_result", tool_name: "ask_person", tool_use_id: "u1", tool_status: "success", summary: "Asked you: Which format?: ok" });
    const waiting = { ...ask, id: "r1:waiting", seq: 3 };
    const whileWaiting = renderToStaticMarkup(<Timeline rows={[call, result, waiting]} live={false} asking={[waiting.id]} />);
    expect(whileWaiting.match(/Which format\?/g) ?? []).toHaveLength(0);
    expect(whileWaiting).toContain("Asked you the question above.");
    const afterAnswer = show([call, result, waiting, { ...reply, id: "4", seq: 4 }]);
    expect(afterAnswer.textContent?.match(/Which format\?/g)).toHaveLength(1);
  });
});
