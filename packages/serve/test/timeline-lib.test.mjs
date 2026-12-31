import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { callWords, CAPS, COMPUTE_CHARGE, foldLabel, groupTimeline, HOST_PHASE, registerLabel, registerTurnEnding, renderText, REQUEST_COST, REQUEST_ENDED, REQUEST_REFUSED, REQUEST_STARTED, timelineOf, timelineReducer, TOOL_COST, TOOL_STARTED } from "../dist/timeline/index.js";
import { assistant, call, custom, inConv, result, user } from "./timeline-lib-support.mjs";
import { piShaped } from "../dist/store-reads/journal.js";
import { KINDS as JOURNAL } from "../dist/runner/journal-kinds.js";

/** The root conversation of a Codex run in QA run 3 (F22: "Write a file called hello.md…", then "Now add a second line
 *  saying goodbye"), as serve wrote it from the adapter's events: the first turn's commentary came in a request whose
 *  only tool call was Codex's own exec (it read ALL_TOOLS), so its entry is text alone, stopReason "stop"; the host's
 *  write came in the next request. */
const CODEX_COMMENTARY = JSON.parse(readFileSync(new URL("./fixtures/timeline-lib/codex-commentary-entries.json", import.meta.url), "utf8"));

const GREP_FIELDS = [
  "id", "timestamp", "created_at", "kind", "summary", "agent_label", "tool_name", "tool_use_id", "tool_status",
  "tool_input_preview", "tool_result_preview", "tool_result_size_bytes", "text",
];
const KINDS = new Set([
  "thinking", "text_block", "tool_use", "tool_result", "phase", "subagent_started", "subagent_progress", "subagent_completed",
  "final_answer", "error", "user_message", "waiting", "usage",
]);
const page = (url, title) => `url: ${url}\ntitle: ${title}\nevidence: evidence/x.json\n---\nbody`;
/** Userinfo is built at run time, so no credential-shaped URL sits in the source. */
const userinfo = (secret) => `${["us", "er"].join("")}:${secret}`;
const SESSION = /A live browser session started/;
/** The rendered lines, without the cost row and the session-opened row, which most tests are not about. */
const lines = (rows, options) =>
  renderText(groupTimeline(rows.filter((row) => row.kind !== "usage" && !SESSION.test(row.summary ?? ""))), options).split("\n").filter(Boolean);
const text = (rows, options) => lines(rows, options).join("\n");
const groups = (rows) => groupTimeline(rows.filter((row) => row.kind !== "usage"));
const norm = (line) => line.slice(10).replace(/(\S) {2,}/g, "$1 ");
const summaries = (rows) => rows.map((row) => row.summary);

test("every row carries the 13 base fields, a known kind, an ISO time and the base caps", () => {
  const long = "x".repeat(5000);
  const rows = timelineOf([
    user(long, 0),
    assistant([{ type: "thinking", thinking: long }, { type: "text", text: long }, call("c1", "bash", { command: long })], 1),
    result("c1", "bash", long, 2),
  ]);
  for (const row of rows) {
    for (const field of GREP_FIELDS) assert.ok(field in row, `${row.id} lacks ${field}`);
    assert.ok(KINDS.has(row.kind));
    assert.match(row.timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(row.created_at, row.timestamp);
    assert.ok((row.summary ?? "").length <= CAPS.summary);
    assert.ok((row.tool_input_preview ?? "").length <= CAPS.preview);
    assert.ok((row.tool_result_preview ?? "").length <= CAPS.preview);
    assert.ok((row.text ?? "").length <= CAPS.text);
    assert.ok(row.tool_status === null || row.tool_status === "success" || row.tool_status === "failed");
  }
  assert.equal(rows.find((row) => row.kind === "tool_result").tool_result_size_bytes, 5000);
});

test("thinking collapses to its first sentence and keeps the full text", () => {
  const [row] = timelineOf([assistant([{ type: "thinking", thinking: "The portal needs a sign-in. I have a saved connection for it." }, call("c", "read", { path: "a.md" })])]);
  assert.equal(row.kind, "thinking");
  assert.equal(row.summary, "Thinking: The portal needs a sign-in.");
  assert.equal(row.text, "The portal needs a sign-in. I have a saved connection for it.");
});

test("a stop answer of one empty text block is an empty final_answer; a stop with no text block at all shows nothing", () => {
  const rows = timelineOf([assistant([{ type: "thinking", thinking: "" }, { type: "text", text: "" }]), assistant([])]);
  assert.deepEqual(rows.filter((r) => r.kind !== "usage").map((r) => [r.kind, r.summary, r.text]), [["final_answer", "", ""]]);
});

test("prose before calls is a text_block; a final stop answer is the final_answer", () => {
  const rows = timelineOf([assistant([{ type: "text", text: "Opening the portal." }, call("c", "read", { path: "a" })]), result("c", "read", "x"), assistant([{ type: "text", text: "Done.\nMore." }])]);
  assert.deepEqual(rows.filter((r) => /text|final/.test(r.kind)).map((r) => [r.kind, r.summary]), [["text_block", "Opening the portal."], ["final_answer", "Done."]]);
});

test("an answer the same turn goes on from is what the agent said, not its answer: Codex's commentary before a tool of its own, in the stored view and the live one alike", () => {
  const live = (entries) => {
    const reducer = timelineReducer();
    reducer.apply(entries.map((entry) => ({ type: "entry_appended", entry })));
    return reducer.rows();
  };
  const said = (rows) => rows.filter((r) => r.kind === "text_block" || r.kind === "final_answer").map((r) => [r.kind, r.summary]);
  for (const view of [timelineOf, live]) {
    assert.deepEqual(said(view(CODEX_COMMENTARY)), [
      ["text_block", "I’ll create `hello.md` in the workspace with the single line `hello`."],
      ["final_answer", "Wrote [hello.md](hello.md) with one line:"],
      ["text_block", "I’ll update `hello.md` to contain `hello` followed by `goodbye` on the second line."],
      ["final_answer", "Updated [hello.md](hello.md) with `goodbye` as the second line."],
    ]);
    // A text answer stays the answer when nothing with content follows it in its turn: a person's message, or a request
    // with nothing in it (a harness's side request, cost only), ends nothing it said.
    const kept = [user("Hi", 0), assistant([{ type: "text", text: "Hello." }], 1), assistant([], 2), user("Again", 3), assistant([{ type: "text", text: "Hello again." }], 4)];
    assert.deepEqual(said(view(kept)), [["final_answer", "Hello."], ["final_answer", "Hello again."]]);
    // Commentary, then an answer of only whitespace, then a call and the real answer: every earlier answer of the turn
    // is what the agent said, the commentary too, and only the last is its answer.
    const quiet = [
      user("Write it.", 0), assistant([{ type: "text", text: "I'll check first." }], 1), assistant([{ type: "text", text: " " }], 2),
      assistant([call("w1", "write", { path: "note.md", content: "noted" })], 3), result("w1", "write", "ok", 4), assistant([{ type: "text", text: "Wrote note.md." }], 5),
    ];
    assert.deepEqual(said(view(quiet)), [["text_block", "I'll check first."], ["text_block", ""], ["final_answer", "Wrote note.md."]]);
  }
  // The live view hears of the change: the row comes again, under its id, as a text_block.
  const reducer = timelineReducer();
  const ids = new Map();
  for (const entry of CODEX_COMMENTARY) for (const row of reducer.apply([{ type: "entry_appended", entry }]).rows) ids.set(row.id, row.kind);
  assert.equal(ids.get("1:33:0"), "text_block");
});

test("a host may name a call's file path its own way (path option): the tool rows and the Saved row use it, the input preview and the entries keep the call's own", () => {
  const work = "/data/runs/r1/work";
  const entries = () => [assistant([call("w", "write", { path: `${work}/hello.md`, content: "hi" })]), result("w", "write", "Successfully wrote to hello.md"), assistant([{ type: "text", text: "Done." }])];
  const path = (p) => (p.startsWith(`${work}/`) ? p.slice(work.length + 1) : p);
  const given = entries();
  const rows = timelineOf(given, { path });
  assert.deepEqual(rows.filter((r) => ["tool_use", "tool_result", "phase"].includes(r.kind)).map((r) => [r.kind, r.summary, r.path ?? null]), [["tool_use", "Wrote hello.md", null], ["tool_result", "Wrote hello.md: ok", null], ["phase", "Saved hello.md", "hello.md"]]);
  assert.match(rows.find((r) => r.kind === "tool_use").tool_input_preview, /\/data\/runs\/r1\/work\/hello\.md/, "the preview is the call's own input");
  assert.equal(given[0].model[0].content[0].arguments.path, `${work}/hello.md`, "the entry is not changed");
  // The live view takes the same option.
  const reducer = timelineReducer({ path });
  reducer.apply(entries().map((entry) => ({ type: "entry_appended", entry })));
  assert.deepEqual(reducer.rows().filter((r) => r.kind === "phase").map((r) => r.summary), ["Saved hello.md"]);
  // Without it, rows name the path as the call gave it.
  assert.deepEqual(timelineOf(entries()).filter((r) => r.kind === "tool_use").map((r) => r.summary), [`Wrote ${work}/hello.md`]);
});

test("folded calls take the host's path option too: two reads by absolute path read \"Read 2 files: a.md, b.md\"; without it, as before", () => {
  const work = "/data/runs/r1/work";
  const path = (p) => (p.startsWith(`${work}/`) ? p.slice(work.length + 1) : p);
  const entries = () => [
    assistant([call("r1", "read", { path: `${work}/a.md` }), call("r2", "read", { path: `${work}/b.md` })]),
    result("r1", "read", "a"), result("r2", "read", "b"),
    assistant([{ type: "text", text: "Read both." }]),
  ];
  const folded = (rows, options) => lines(rows, options).find((line) => /Read 2 files/.test(line)) ?? "";
  assert.match(folded(timelineOf(entries(), { path }), { path }), /Read 2 files: a\.md, b\.md/);
  assert.ok(folded(timelineOf(entries())).includes(`Read 2 files: ${work}/a.md, ${work}/b.md`), folded(timelineOf(entries())));
  // The preview stays the call's own.
  assert.equal(timelineOf(entries(), { path }).find((r) => r.kind === "tool_use").tool_input_preview, `${work}/a.md`);
});

test("a round of three browser_read folds to one line and shows its failure", () => {
  const rows = timelineOf([
    assistant([call("a", "browser_read"), call("b", "browser_read"), call("c", "browser_read")], 0),
    result("c", "browser_read", page("https://b.example/billing/invoices", "Invoices"), 3),
    result("a", "browser_read", page("https://a.example/billing", "Billing"), 1),
    result("b", "browser_read", '{"ok":false,"message":"the page says \\"Session expired\\""}', 2, { isError: true }),
  ]);
  const calls = groupTimeline(rows).find((g) => g.type === "calls");
  assert.deepEqual(calls.calls.map((c) => [c.use.tool_use_id, c.result.tool_use_id]), [["a", "a"], ["b", "b"], ["c", "c"]]);
  const out = lines(rows);
  assert.equal(out.length, 2);
  assert.match(out[0], /^\d\d:\d\d:\d\d  Read 3 pages: a\.example\/billing, b\.example\/billing\/invoices +2 ok, 1 failed$/);
  assert.equal(out[1], `${" ".repeat(12)}Read the page failed: the page says "Session expired"`);
  assert.equal(text(rows, { fold: false }).split("\n").filter((line) => /ok$/.test(line)).length, 2);
});

test("a round of different tools has a header and one line per call", () => {
  const rows = timelineOf([
    assistant([call("a", "run", { code: "await page.click('#go')" }), call("b", "screenshot")], 0),
    result("a", "run", "ok", 1, { details: { sent: [{ method: "GET", url: "https://portal.example/billing?token=abc", held: null }] } }),
    result("b", "screenshot", "url: https://portal.example/billing", 1),
  ]);
  const out = lines(rows);
  assert.match(out[0], /Ran 2 tools$/);
  assert.match(out[1], /^ {12}Acted on the page \(1 request sent: GET portal\.example\/billing\) +ok$/);
  assert.match(out[2], /^ {12}Took a screenshot +ok$/);
});

// A browser that takes only actions (a local Chrome over CDP) refuses code before it runs, as pi-browser's typed
// failure `code: "refused"`. Its row says what the browser refused, never that the page in the code failed to open; any
// other failure of the same call still reads as the call's own label, failed.
test("a run the browser refused before it ran says the browser refused it, not that its page failed to open; another failure reads as before", () => {
  const refusal = (message, effect = "none") => JSON.stringify({ ok: false, code: "refused", retryable: false, effect, message });
  const CODE = "run code is not available on this browser (the agent's browser computer): send actions instead.";
  const rows = timelineOf([
    assistant([call("a", "run", { code: "await page.goto('https://iana.org/help/example-domains')" })], 0),
    result("a", "run", refusal(CODE), 1, { isError: true }),
    assistant([call("b", "run", { code: "await page.click('#go')" })], 2),
    result("b", "run", refusal(CODE), 3, { isError: true }),
    assistant([call("c", "run", { actions: [{ op: "scroll" }] })], 4),
    result("c", "run", refusal("run takes the ops goto, click, hover, fill, type, press and select, not \"scroll\""), 5, { isError: true }),
    assistant([call("d", "run", { code: "await page.goto('https://iana.org/help/example-domains')" })], 6),
    result("d", "run", JSON.stringify({ ok: false, code: "navigation_failed", retryable: true, effect: "none", message: "net::ERR_NAME_NOT_RESOLVED" }), 7, { isError: true }),
    assistant([call("e", "run", { actions: [{ op: "click", id: "0-1" }, { op: "click", id: "0-2" }] })], 8),
    result("e", "run", refusal("The person took the browser after the first action.", "partial"), 9, { isError: true }),
  ]);
  const done = (id) => rows.find((row) => row.kind === "tool_result" && row.tool_use_id === id);
  assert.deepEqual([done("a").summary, done("a").tool_status], [`The browser refused the code to open iana.org/help/example-domains: ${CODE}`, "failed"]);
  assert.equal(done("b").summary, `The browser refused the agent's code: ${CODE}`);
  assert.equal(done("c").summary, 'The browser refused the action: run takes the ops goto, click, hover, fill, type, press and select, not "scroll"');
  assert.equal(done("d").summary, "Opened iana.org/help/example-domains failed: net::ERR_NAME_NOT_RESOLVED", "a page that failed to open still says so");
  assert.equal(done("e").summary, "Acted on the page failed: The person took the browser after the first action.", "a refusal after some actions ran is no refusal before it ran");
});

// The browser's actions, as a person reads them: where a goto went, how the page was moved, and an act on an element.
test("a run's actions read in plain words, a mixed batch in order, with the requests it sent", () => {
  const goto = { op: "goto", url: "https://shop.example/cart?token=abc" };
  const click = { op: "click", id: "0-1" };
  const sent = { sent: [{ method: "POST", url: "https://shop.example/pay?token=abc", held: null }] };
  const refused = JSON.stringify({ ok: false, code: "refused", retryable: false, effect: "none", message: "There is no earlier page in this tab." });
  const cases = [
    [[goto], "Opened shop.example/cart"],
    [[{ op: "scroll", to: "down" }], "Scrolled down"],
    [[{ op: "scroll", to: "up", id: "0-1" }], "Scrolled up"],
    [[{ op: "scroll", to: "bottom" }], "Scrolled to the bottom"],
    [[{ op: "wait", seconds: 20 }], "Waited 20 seconds"],
    [[{ op: "wait", seconds: 1 }], "Waited 1 second"],
    [[{ op: "back" }], "Went back a page"],
    [[click, { op: "fill", id: "0-2", value: "x" }], "Acted on the page"],
    [[goto, { op: "wait", seconds: 5 }], "Opened shop.example/cart, waited 5 seconds"],
    [[goto, click, click, { op: "back" }], "Opened shop.example/cart, acted on the page, +1 more"],
    [[goto, click], "Opened shop.example/cart, acted on the page (1 request sent: POST shop.example/pay)", "ok", { details: sent }],
    [[click, { op: "wait", seconds: 2 }], "Acted on the page, waited 2 seconds (1 request sent: POST shop.example/pay)", "ok", { details: sent }],
    [[{ op: "back" }], "The browser refused the action: There is no earlier page in this tab.", refused, { isError: true }],
    [[goto, { op: "back" }], "The browser refused the action: There is no earlier page in this tab.", refused, { isError: true }],
    // Steps the batch never reached are not claimed: the rest after a click that opened a tab, and those after a failure.
    [[goto, click, { op: "wait", seconds: 5 }, { op: "back" }], "Opened shop.example/cart, acted on the page", "[ok] click\n[stopped] 2 more actions not run: they name the old tab's snapshot ids."],
    [[goto, { op: "wait", seconds: 5 }, { op: "back" }], "Opened shop.example/cart, waited 5 seconds failed: The page closed.", JSON.stringify({ ok: false, code: "command_failed", effect: "partial", completed: 1, message: "The page closed." }), { isError: true }],
    [[goto, { op: "wait", seconds: 5 }], "Opened shop.example/cart failed: The page did not load.", JSON.stringify({ ok: false, code: "command_failed", effect: "possibly_effected", message: "The page did not load." }), { isError: true }],
  ];
  for (const [actions, words, answer = "ok", more] of cases) {
    const rows = timelineOf([assistant([call("a", "run", { actions })], 0), result("a", "run", answer, 1, more)]);
    const summary = rows.find((row) => row.kind === "tool_result").summary;
    assert.ok(summary === words || summary === `${words}: ok`, `${summary} is not ${words}`);
  }
});

test("rounds of one call of one tool fold across rounds; thinking, a row or a failure ends the fold", () => {
  const bash = (id, t) => [assistant([call(id, "bash", { command: `ls ${id}` })], t), result(id, "bash", "ok", t)];
  const folded = timelineOf([...bash("a", 0), ...bash("b", 1), ...bash("c", 2)]);
  assert.equal(groups(folded).length, 1);
  assert.match(text(folded), /^\d\d:\d\d:\d\d  Ran 3 commands +3 ok$/);

  const thought = timelineOf([...bash("a", 0), assistant([{ type: "thinking", thinking: "Changing course." }, call("b", "bash", { command: "ls b" })], 1), result("b", "bash", "ok", 1)]);
  assert.equal(groups(thought).filter((g) => g.type === "calls").length, 2);

  const failing = timelineOf([...bash("a", 0), assistant([call("b", "bash", { command: "x" })], 1), result("b", "bash", "no", 1, { isError: true }), ...bash("c", 2)]);
  assert.equal(groups(failing).filter((g) => g.type === "calls").length, 3);

  const waiting = timelineOf([...bash("a", 0), custom("agent.handover", { state: "waiting" }), ...bash("b", 1)]);
  assert.equal(groups(waiting).filter((g) => g.type === "calls").length, 2);
});

test("retries are never deduped", () => {
  const attempt = (id, t, isError) => [assistant([call(id, "web_fetch", { url: "https://x.example/a?q=1" })], t), result(id, "web_fetch", isError ? "boom" : "fine", t, { isError })];
  const rows = timelineOf([...attempt("a", 0, true), ...attempt("b", 1, true), ...attempt("c", 2, false)]);
  assert.equal(text(rows).split("\n").filter((line) => /Fetched x\.example\/a +(ok|failed)$/.test(line)).length, 3);
  assert.equal(rows.filter((row) => row.kind === "tool_use").length, 3);
});

test("a fetch whose page says it was refused, or failed, reads as that and as failed, never ok", () => {
  const page = (fields) => JSON.stringify({ ok: false, url: "", status: 0, title: "", text: "", links: [], ...fields });
  const rows = timelineOf([
    assistant([call("a", "web_fetch", { url: "http://x.example:8080/health" })], 0),
    result("a", "web_fetch", page({ url: "http://x.example:8080/health", refused: "refused: port 8080 is not 80 or 443", via: "direct" }), 0),
    assistant([call("b", "web_fetch", { url: "https://down.example/x" })], 1),
    result("b", "web_fetch", page({ url: "https://down.example/x", error: "timed out after 15000 ms" }), 1),
    assistant([call("c", "web_fetch", { url: "https://example.com" })], 2),
    result("c", "web_fetch", JSON.stringify({ ok: true, url: "https://example.com/", status: 200, title: "Example Domain", text: "x", links: [], via: "direct" }), 2),
  ]);
  assert.deepEqual(rows.filter((row) => row.kind === "tool_result").map((row) => [row.summary, row.tool_status]), [
    ["Tried to fetch x.example:8080/health: refused: port 8080 is not 80 or 443", "failed"],
    ["Tried to fetch down.example/x: failed: timed out after 15000 ms", "failed"],
    ["Fetched example.com: ok", "success"],
  ]);
  assert.deepEqual(rows.filter((row) => row.kind === "tool_use").map((row) => row.summary), ["Tried to fetch x.example:8080/health", "Tried to fetch down.example/x", "Fetched example.com"]);
  const rendered = text(rows);
  assert.match(rendered, /Tried to fetch x\.example:8080\/health +failed$/m);
  assert.match(rendered, /Fetched example\.com +ok$/m);
});

test("web_save reads as the file it saved, a Saved row at the path it answered (media/ for a bare name), and a refusal in its own words", () => {
  const rows = timelineOf([
    assistant([call("a", "web_save", { url: "https://v3.fal.example/files/abc/cat.png", path: "cat.png" })], 0),
    result("a", "web_save", JSON.stringify({ ok: true, path: "media/cat.png", bytes: 264, content_type: "image/png", url: "https://v3.fal.example/files/abc/cat.png" }), 0),
    assistant([call("b", "web_save", { url: "http://127.0.0.1/x.png", path: "media/x.png" })], 1),
    result("b", "web_save", JSON.stringify({ ok: false, url: "http://127.0.0.1/x.png", path: "media/x.png", refused: "refused: 127.0.0.1 is not a public host" }), 1),
  ]);
  assert.deepEqual(rows.filter((row) => ["tool_use", "tool_result", "phase"].includes(row.kind)).map((row) => [row.kind, row.summary, row.tool_status ?? null, row.path ?? null]), [
    ["tool_use", "Saved media/cat.png from v3.fal.example", null, null],
    ["tool_result", "Saved media/cat.png from v3.fal.example: ok", "success", null],
    ["phase", "Saved media/cat.png", null, "media/cat.png"],
    ["tool_use", "Tried to save media/x.png from 127.0.0.1", null, null],
    ["tool_result", "Tried to save media/x.png from 127.0.0.1: refused: 127.0.0.1 is not a public host", "failed", null],
  ]);
});

test("a result closes its call by id, whatever its order", () => {
  const rows = timelineOf([
    assistant([call("a", "read", { path: "one.md" }), call("b", "read", { path: "two.md" })], 0),
    result("b", "read", "two", 1),
    result("a", "read", "one", 2),
  ]);
  const [group] = groupTimeline(rows);
  assert.deepEqual(group.calls.map((c) => [c.use.tool_use_id, c.result.tool_use_id]), [["a", "a"], ["b", "b"]]);
  assert.match(text(rows), /Read 2 files: one\.md, two\.md +2 ok$/);
});

test("a nested call sits under its parent, and its result closes it", () => {
  const reducer = timelineReducer({ conversationId: 1 });
  reducer.apply([{ type: "message_end", entry: assistant([call("p", "codemode", { code: "..." })], 0) }]);
  reducer.apply([
    { type: "tool_execution_start", toolCallId: "p/1", toolName: "read", args: { path: "a.md" }, parentToolCallId: "p", parentTaskId: 5 },
    { type: "tool_execution_end", toolCallId: "p/1", toolName: "read", parentToolCallId: "p", result: { taskId: 6, isError: false, structuredOutput: "hello", diagnostics: [] } },
    { type: "tool_execution_start", toolCallId: "p/2", toolName: "read", args: { path: "b.md" }, parentToolCallId: "p", parentTaskId: 5 },
    { type: "tool_execution_end", toolCallId: "p/2", toolName: "read", parentToolCallId: "p", result: { taskId: 7, isError: true, diagnostics: [{ severity: "error", message: "no such file" }] } },
    { type: "tool_execution_end", toolCallId: "p", toolName: "codemode", entry: result("p", "codemode", "done", 3) },
  ]);
  const rows = reducer.rows();
  const inner = rows.filter((row) => row.parent_tool_use_id === "p");
  assert.deepEqual(inner.map((row) => [row.kind, row.tool_use_id]), [["tool_use", "p/1"], ["tool_result", "p/1"], ["tool_use", "p/2"], ["tool_result", "p/2"]]);
  const [group] = groupTimeline(rows);
  assert.equal(group.calls.length, 1);
  assert.equal(group.calls[0].inner[0].calls.length, 2);
  assert.deepEqual(text(rows).split("\n").map(norm), [
    "Ran a script ok",
    "  Read 2 files: a.md, b.md 1 ok, 1 failed",
    "    Read b.md failed: no such file",
  ]);
});

for (const [label, id, parent, expected] of [
  ["explicit SDK parent", "callback", "workflow", "workflow"],
  ["derived managed parent", "script/1", undefined, "script"],
  ["managed nesting precedence", "script/1", "other", "script"],
]) test(`recorded call projection preserves ${label} on its call and result`, () => {
  const shaped = piShaped([
    { kind: JOURNAL.callStart, data: { callId: id, tool: "read", input: {}, ...(parent ? { parentCallId: parent } : {}) } },
    { kind: JOURNAL.callEnd, data: { callId: id, tool: "read", status: "done", output: "read" } },
  ]);
  assert.equal(shaped[0].recordedCall, true, "SDK and managed journal calls share this projection");
  assert.equal(shaped[0].data.parentCallId, parent);
  const rows = timelineOf(shaped).filter(row => row.tool_use_id === id);
  assert.deepEqual(rows.map(row => [row.kind, row.parent_tool_use_id]), [["tool_use", expected], ["tool_result", expected]]);
});

test("a recorded call the run's end closed (withRun) reads interrupted with no status, never failed; one a crash cut reads interrupted too and keeps its status, failed", () => {
  const shaped = piShaped([
    { kind: JOURNAL.callStart, data: { callId: "exec", tool: "exec", input: {}, nests: true } },
    { kind: JOURNAL.callEnd, data: { callId: "exec", status: "interrupted", withRun: true } },
    { kind: JOURNAL.callStart, data: { callId: "cut", tool: "read", input: { path: "x" } } },
    { kind: JOURNAL.callEnd, data: { callId: "cut", status: "interrupted" } },
  ]);
  const rows = timelineOf(shaped);
  const end = rows.find((row) => row.kind === "tool_result" && row.tool_use_id === "exec");
  assert.deepEqual([end.tool_status, end.summary, end.refused], [null, "Using tool: exec interrupted", undefined]);
  assert.match(end.tool_result_preview, /^interrupted: /);
  assert.equal(rows.find((row) => row.kind === "tool_result" && row.tool_use_id === "cut").tool_status, "failed");
  assert.match(text(rows), /Using tool: exec +interrupted\n.*Read x +interrupted/);
});

test("a subagent's rows sit under the call that spawned it", () => {
  const rows = timelineOf([
    user("Find the invoice", 0),
    assistant([call("sub", "subagent", { task: "Find the invoice\nin the portal" })], 1),
    inConv(assistant([call("k1", "read", { path: "inv.md" })], 2), 2),
    inConv(result("k1", "read", "INV-1", 3), 2),
    result("sub", "subagent", "found INV-1", 4, { details: { conversationId: 2 } }),
  ]);
  assert.equal(rows.find((row) => row.tool_use_id === "k1" && row.kind === "tool_use").parent_tool_use_id, "sub");
  assert.deepEqual(rows.filter((row) => row.kind.startsWith("subagent_")).map((row) => row.summary), ["Subagent: Find the invoice", "Subagent done: found INV-1"]);
  const groups = groupTimeline(rows);
  assert.deepEqual(groups.map((g) => g.type), ["row", "calls", "row"]);
  assert.deepEqual(lines(rows).map(norm), [
    "You: Find the invoice",
    "Using tool: subagent ok",
    "  Subagent: Find the invoice",
    "  Read inv.md ok",
    "  Subagent done: found INV-1",
  ]);
});

/** The rows of one sub-agent that answered `answer`, asked beside or before its lead goes on. */
const spawnRows = (answer, details = {}, options) => timelineOf([
  user("Add them up", 0),
  assistant([call("sub", "subagent", { task: "Add" })], 1),
  result("sub", "subagent", answer, 2, { details: { conversationId: 2, ...details } }),
], options);
const doneOf = (answer, options) => spawnRows(answer, {}, options).find((row) => row.kind === "subagent_completed").summary;

test("a sub-agent's JSON answer reads as the first line of its `answer` on the done row, fenced or bare", () => {
  const said = JSON.stringify({ answer: "1500500\nsummed 1 to 1000 and 1001", sources: [] }, null, 2);
  for (const answer of ['```json\n' + said + '\n```', `~~~\n${said}\n~~~\n`, `\n${said}\n`]) assert.equal(doneOf(answer), "Subagent done: 1500500", answer);
});

test("a fenced block that is no whole JSON answer reads as the code inside the fence on the done row, never the fence", () => {
  for (const [answer, shown] of [
    ['```json\n{\n  "total": 1500500\n}\n```', '{ "total": 1500500 }'],
    ['```json\n{\n  "answer": "",\n  "total": 2\n}\n```', '{ "answer": "", "total": 2 }'],
    ['```json\n{\n  "answer": "15005', '{ "answer": "15005'],
    ['```json\n{"answer": "one"}\n```\nand then some', '{"answer": "one"}'],
    ['```python\n{"answer": "one"}\n```', '{"answer": "one"}'],
  ]) assert.equal(doneOf(answer), `Subagent done: ${shown}`, answer);
});

test("the done row takes links and redacted words out of the answer it found, one JSON escapes hid too", () => {
  assert.equal(doneOf('{"answer": "see https:\\/\\/example.com/a?token=abc"}'), "Subagent done: see https://example.com/a?token=\u2026");
  const redact = (words) => words.replaceAll("hunter2", "[redacted]");
  assert.equal(doneOf('{"answer": "the word is hunter\\u0032"}', { redact }), "Subagent done: the word is [redacted]");
});

test("a spawn whose child runs beside its lead has no done row", () => {
  assert.deepEqual(spawnRows('```json\n{"answer": "x"}\n```', { spawnOnly: true }).filter((row) => row.kind.startsWith("subagent_")).map((row) => row.kind), ["subagent_started"]);
});

test("a user message, a steer after a tool round, a custom input kind with an author", () => {
  const rows = timelineOf([
    user("Check the build", 0),
    assistant([call("a", "bash", { command: "make" })], 1),
    result("a", "bash", "ok", 2),
    user("Use pnpm", 3),
    custom("chat.mention", { author: "ann" }, { model: [{ role: "user", content: "ann: can you check?\nthanks", timestamp: Date.UTC(2026, 9, 15, 20, 15) }] }),
  ]);
  assert.deepEqual(rows.filter((r) => r.kind === "user_message").map((r) => r.summary), ["You: Check the build", "You (steer): Use pnpm", "ann: ann: can you check?"]);
});

test("a message after a tool round that ends the turn is the person's next message, not a steer", () => {
  registerTurnEnding("probe_ask");
  const rows = timelineOf([
    user("Pick a region", 0),
    assistant([call("a", "probe_ask", { question: "Which one?" })], 1),
    result("a", "probe_ask", "asked", 2),
    user("EU", 3),
    assistant([call("b", "bash", { command: "make" })], 4),
    result("b", "bash", "ok", 5),
    user("Use pnpm", 6),
    assistant([call("c", "bash", { command: "ls" }), call("d", "probe_ask", { question: "Sure?" })], 7),
    result("c", "bash", "ok", 8),
    result("d", "probe_ask", "asked", 9),
    user("Yes", 10),
    assistant([call("e", "probe_ask", { question: "Which city?" }), call("f", "probe_ask", { question: "Which day?" })], 11),
    result("e", "probe_ask", "asked", 12),
    result("f", "probe_ask", "asked", 13),
    user("Paris, Monday", 14),
  ]);
  assert.deepEqual(
    rows.filter((r) => r.kind === "user_message").map((r) => r.summary),
    ["You: Pick a region", "You: EU", "You (steer): Use pnpm", "You: Yes", "You: Paris, Monday"],
    "a round that asked the person ends the turn, whatever calls stood beside the question; one that did not goes on, so what comes in it steers",
  );
});

test("a failed call of a turn-ending tool does not end the turn: the agent goes on, so a message then steers", () => {
  registerTurnEnding("probe_ask");
  const rows = timelineOf([
    user("Pick a region", 0),
    assistant([call("a", "probe_ask", { question: "Which one?" })], 1),
    result("a", "probe_ask", "probe_ask is not a tool of this agent", 2, { isError: true }),
    user("Use EU", 3),
  ]);
  assert.deepEqual(rows.filter((r) => r.kind === "user_message").map((r) => r.summary), ["You: Pick a region", "You (steer): Use EU"]);
});

test("a message after a turn a stop cut is the person's next message, not a steer, in the stored view and the live one alike", () => {
  const userMessages = (rows) => rows.filter((r) => r.kind === "user_message").map((r) => r.summary);
  const live = (entries) => {
    const reducer = timelineReducer();
    reducer.apply(entries.map((entry) => ({ type: "entry_appended", entry })));
    return reducer.rows();
  };
  // The request after the round had left when the stop came: its end mark, and no answer.
  const request = [
    user("Write three files", 0),
    custom(REQUEST_STARTED, {}),
    assistant([call("a", "write", { path: "planet1.md" })], 1),
    result("a", "write", "ok", 2),
    custom(REQUEST_STARTED, {}),
    custom(REQUEST_ENDED, {}),
    user("Continue where you left off.", 3),
    custom(REQUEST_STARTED, {}),
    assistant([call("b", "write", { path: "planet2.md" })], 4),
    result("b", "write", "ok", 5),
    user("Use shorter paragraphs", 6),
  ];
  // The stop came while a call ran: its result is the abort's.
  const tool = [
    user("Build it", 0),
    assistant([call("c", "bash", { command: "make" }), call("d", "bash", { command: "sleep 60" })], 1),
    result("c", "bash", "ok", 2),
    { ...result("d", "bash", "", 3, { isError: true }), data: { diagnostics: [{ severity: "error", code: "aborted", message: "Tool bash was aborted" }] } },
    user("Go on", 4),
  ];
  // A request withdrawn before it left (unsent) cut no turn: a message then still steers.
  const withdrawn = [
    user("Check the build", 0),
    assistant([call("e", "bash", { command: "make" })], 1),
    result("e", "bash", "ok", 2),
    custom(REQUEST_STARTED, {}),
    custom(REQUEST_ENDED, { unsent: true }),
    user("Use pnpm", 3),
  ];
  for (const view of [timelineOf, live]) {
    assert.deepEqual(userMessages(view(request)), ["You: Write three files", "You: Continue where you left off.", "You (steer): Use shorter paragraphs"], "a later round's message steers again");
    assert.deepEqual(userMessages(view(tool)), ["You: Build it", "You: Go on"]);
    assert.deepEqual(userMessages(view(withdrawn)), ["You: Check the build", "You (steer): Use pnpm"]);
  }
});

test("a failed model request is an error row; an aborted partial is nothing", () => {
  const rows = timelineOf([
    assistant([], 0, { stopReason: "error", errorMessage: "529 overloaded\nretry later" }),
    assistant([{ type: "text", text: "cut off" }], 1, { stopReason: "aborted" }),
  ]);
  // The cut request's partial usage is not what it cost, so the sum is unknown (the cost test below).
  assert.deepEqual(rows.map((r) => [r.kind, r.summary]), [["error", "Model request failed: 529 overloaded"], ["usage", "Cost so far: $0.0100 known, 1 not priced, over 2 model requests"]]);
});

test("a reset, a compaction and a changed prompt are phase rows; the first system entry is not", () => {
  const system = () => ({ kind: "pi.system", id: undefined, conversationId: 1, model: [{ role: "system", content: "" }] });
  const rows = timelineOf([
    system(),
    custom("pi.reset", undefined, { model: [{ role: "user", content: "Handoff: the invoice is INV-1." }] }),
    custom("pi.compaction", undefined, { model: [{ role: "user", content: "Summary of the work." }] }),
    system(),
  ]);
  assert.deepEqual(rows.map((r) => [r.summary, r.text]), [["Context reset", "Handoff: the invoice is INV-1."], ["Summarized older context", "Summary of the work."], ["Tools changed", null]]);
});

test("cost: a sum, and unknown when any answer carries none, never $0", () => {
  const known = timelineOf([assistant([{ type: "text", text: "a" }], 0)]).at(-1);
  assert.equal(known.summary, "Cost so far: $0.0100 over 1 model request");
  assert.deepEqual(known.usage, { usd: 0.01, requests: 1 });
  const unknown = timelineOf([assistant([{ type: "text", text: "a" }], 0), assistant([{ type: "text", text: "b" }], 1, { usage: undefined })]).at(-1);
  assert.equal(unknown.summary, "Cost so far: $0.0100 known, 1 not priced, over 2 model requests");
  assert.equal(unknown.usage.usd, null);
});

test("cost: a request marked as it left and cut before its first content counts, at an unknown cost; one still in flight does not make it unknown", () => {
  const started = { kind: REQUEST_STARTED, data: {} };
  const ended = { kind: REQUEST_ENDED, data: {} };
  const a = assistant([{ type: "text", text: "a" }], 0);
  assert.deepEqual(timelineOf([started, ended, a]).at(-1).usage, { usd: 0.01, requests: 1 }, "marked, ended, answered: one priced request");
  assert.deepEqual(timelineOf([started, a, ended]).at(-1).usage, { usd: 0.01, requests: 1 }, "in either order");
  assert.deepEqual(timelineOf([started, ended, a, started]).at(-1).usage, { usd: 0.01, requests: 2 }, "the next request in flight: the sum so far");
  const stopped = timelineOf([started, ended, a, started, ended]).at(-1);
  assert.deepEqual(stopped.usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "stopped before its first content: ended with no entry");
  assert.equal(stopped.summary, "Cost so far: $0.0100 known, 1 not priced, over 2 model requests");
  assert.deepEqual(timelineOf([started, ended, a, started, started]).at(-1).usage, { usd: null, requests: 3, so_far_usd: 0.01, unpriced: 1 }, "a crash cut one, and the next process's is in flight");
  // A run settled with its last request unanswered (its process died mid-request, and it never resumed): that request
  // was cut, not in flight.
  assert.deepEqual(timelineOf([started, a, started], { settled: true }).at(-1).usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 });
  assert.deepEqual(timelineOf([user("hi", 0), started], { settled: true }).map((r) => [r.kind, r.usage ?? null]), [["user_message", null], ["usage", { usd: null, requests: 1, so_far_usd: 0, unpriced: 1 }]], "its only request, cut");
  // While it runs, one request in flight alone makes no usage row yet; its answer makes one.
  assert.deepEqual(timelineOf([user("hi", 0), started]).map((r) => r.kind), ["user_message"], "in flight alone: no usage row");
  assert.deepEqual(timelineOf([user("hi", 0), started, a]).at(-1).usage, { usd: 0.01, requests: 1 }, "answered: its row");
  // A run written before requests were marked reads as it did.
  assert.deepEqual(timelineOf([a]).at(-1).usage, { usd: 0.01, requests: 1 });
  // A run written before requests were marked, continued after: its earlier answers are not the marked requests' entries.
  assert.deepEqual(timelineOf([a, started, ended]).at(-1).usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "the new request was cut");
  assert.deepEqual(timelineOf([a, started, assistant([{ type: "text", text: "b" }], 1)]).at(-1).usage, { usd: 0.02, requests: 2 }, "the new request answered");
  assert.deepEqual(timelineOf([a, started], { settled: true }).at(-1).usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "settled with the new one unanswered");
});

test("cost: a compaction's summary is a paid request: its cost is summed; one aborted, or open when the run settles, makes the cost unknown; one in flight beside a generation does not", () => {
  const started = { kind: REQUEST_STARTED, data: {} };
  const compacting = { kind: REQUEST_STARTED, data: { request: "compaction" } };
  const summarized = (usd) => ({ kind: REQUEST_COST, data: { request: "compaction", usd } });
  const aborted = { kind: REQUEST_ENDED, data: { request: "compaction" } };
  const a = assistant([{ type: "text", text: "a" }], 0);
  assert.deepEqual(timelineOf([started, a, compacting, summarized(0.005)]).at(-1).usage, { usd: 0.015, requests: 2 });
  assert.deepEqual(timelineOf([started, a, compacting, summarized(null)]).at(-1).usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "a summary of unknown price");
  assert.deepEqual(timelineOf([started, a, compacting, aborted]).at(-1).usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "aborted before its answer");
  assert.deepEqual(timelineOf([started, a, compacting, started]).at(-1).usage, { usd: 0.01, requests: 3 }, "a compaction and a generation both in flight");
  assert.deepEqual(timelineOf([started, a, compacting], { settled: true }).at(-1).usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "open when the run settled");
});

test("cost: a tool's own request, marked with its label as a compaction is, is a side request: its cost is summed, and one open when the run settles makes the cost unknown", () => {
  const started = { kind: REQUEST_STARTED, data: {} };
  const searching = { kind: REQUEST_STARTED, data: { request: "web_search" } };
  const a = assistant([{ type: "text", text: "a" }], 0);
  assert.deepEqual(timelineOf([started, a, searching, { kind: REQUEST_COST, data: { request: "web_search", usd: 0.012 } }]).at(-1).usage, { usd: 0.022, requests: 2 });
  assert.deepEqual(timelineOf([started, searching, a]).at(-1).usage, { usd: 0.01, requests: 2 }, "a search in flight beside its generation");
  assert.deepEqual(timelineOf([started, a, searching], { settled: true }).at(-1).usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "open when the run settled");
  assert.deepEqual(timelineOf([{ kind: REQUEST_STARTED, data: { request: 3 } }, a]).at(-1).usage, { usd: 0.01, requests: 1 }, "a harness's numbered request is a generation's");
  const priced = (usd) => ({ kind: REQUEST_COST, data: { request: "web_search", usd } });
  assert.deepEqual(timelineOf([started, a, searching, searching]).at(-1).usage, { usd: 0.01, requests: 3 }, "two searches in flight at once, neither cut");
  assert.deepEqual(timelineOf([started, a, searching, searching, priced(0.012)]).at(-1).usage, { usd: 0.022, requests: 3 }, "one priced, the other still in flight");
  assert.deepEqual(timelineOf([started, a, searching, searching, priced(0.012)], { settled: true }).at(-1).usage, { usd: null, requests: 3, so_far_usd: 0.022, unpriced: 1 }, "settled with one never priced");
});

test("cost: the run's computer time is in its cost and no tool call: its charges add to the usage row's cost, never to its metered tool calls", async () => {
  const { COMPUTE_TOOL } = await import("../dist/cap.js");
  assert.equal(COMPUTE_CHARGE, COMPUTE_TOOL, "the tool computer time is booked under");
  const a = assistant([{ type: "text", text: "a" }], 0);
  // One stretch of the computer's time, booked per priced resource, under no call.
  const time = [custom(TOOL_COST, { tool: COMPUTE_TOOL, charged_by: "archil", tag: "memory", usd: 0.002 }), custom(TOOL_COST, { tool: COMPUTE_TOOL, charged_by: "archil", tag: "vcpu", usd: 0.001 })];
  const usageOf = (entries) => timelineOf(entries).findLast((row) => row.kind === "usage");
  assert.deepEqual([usageOf([a, ...time]).summary, usageOf([a, ...time]).usage], ["Cost so far: $0.0130 over 1 model request", { usd: 0.013, requests: 1 }]);
  const paid = custom(TOOL_COST, { tool: "monid:faux/person/enrich", charged_by: "monid", usd: 0.003, call: "c1" });
  assert.equal(usageOf([a, ...time, paid]).summary, "Cost so far: $0.0160 over 1 model request and 1 metered tool call", "a paid tool's call still counts");
  assert.deepEqual(usageOf(time)?.usage, { usd: 0.003, requests: 0 }, "a cost of computer time alone still has its row");
  assert.equal(usageOf(time).summary, "Cost so far: $0.0030 over 0 model requests", "and says its cost, never \"no model request sent\"");
});

test("cost: a paid tool's charge is summed with the requests and shown on a line of its own; an unknown one makes the cost unknown; it is no request", () => {
  const a = assistant([{ type: "text", text: "a" }], 0);
  const charged = (usd) => custom(TOOL_COST, { tool: "monid:faux/person/enrich", charged_by: "monid", usd, call: "c1" });
  const rows = timelineOf([a, charged(0.003)]);
  assert.deepEqual(rows.map((r) => [r.kind, r.summary, r.tool_name, r.tool_use_id]), [
    ["final_answer", "a", null, null],
    ["phase", "Tool cost: monid charged $0.0030 for monid:faux/person/enrich", "monid:faux/person/enrich", "c1"],
    ["usage", "Cost so far: $0.0130 over 1 model request and 1 metered tool call", null, null],
  ]);
  assert.deepEqual(rows.at(-1).usage, { usd: 0.013, requests: 1 });
  assert.deepEqual(rows[1].usage, { usd: 0.003, requests: 0 }, "its line carries the charge alone, no request");
  const unknown = timelineOf([a, charged(null)]);
  assert.deepEqual(unknown.find((r) => r.kind === "phase").usage, { usd: null, requests: 0 });
  assert.equal(unknown.find((r) => r.kind === "phase").summary, "Tool cost: monid charged an unknown amount for monid:faux/person/enrich");
  assert.deepEqual(unknown.at(-1).usage, { usd: null, requests: 1, so_far_usd: 0.01, unpriced: 1 }, "never $0: the known part, and the charge with no price");
  assert.deepEqual(timelineOf([charged(0.003)]).at(-1).usage, { usd: 0.003, requests: 0 }, "a charge alone makes the row");
});

test("cost: a paid tool call marked before it is sent is in flight while the run is; settled unsettled, a crash cut it and the cost is unknown, never its held figure; its charge settles it", () => {
  const a = assistant([{ type: "text", text: "a" }], 0);
  const marked = (heldUsd, call = "c1") => custom(TOOL_STARTED, { tool: "monid:faux/person/enrich", charged_by: "monid", call, heldUsd });
  const charged = (usd, call = "c1") => custom(TOOL_COST, { tool: "monid:faux/person/enrich", charged_by: "monid", call, usd });
  assert.deepEqual(timelineOf([a, marked(0.05)]).at(-1).usage, { usd: 0.01, requests: 1 }, "in flight: the sum so far");
  const cut = timelineOf([a, marked(1)], { settled: true }).at(-1);
  assert.deepEqual([cut.usage, cut.summary], [{ usd: null, requests: 1, so_far_usd: 0.01, unpriced: 1 }, "Cost so far: $0.0100 known, 1 not priced, over 1 model request and 1 metered tool call"], "never 1.01: the hold is no charge; the cut call is a charge with no price");
  assert.deepEqual(timelineOf([a, marked(1), charged(0.003)], { settled: true }).at(-1).usage, { usd: 0.013, requests: 1 }, "settled by its charge");
  assert.deepEqual(timelineOf([marked(0.05)], { settled: true }).at(-1).usage, { usd: null, requests: 0, so_far_usd: 0, unpriced: 1 });
});

test("a request the host refused before it left (a cancelled run) is not a request: its error entry is neither counted nor shown", () => {
  const refused = { kind: REQUEST_REFUSED, data: {} };
  const answer = (stopReason, errorMessage) => ({ kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason, errorMessage, usage: { input: 0, output: 0, cost: { total: 0 } } }] });
  assert.deepEqual(timelineOf([user("hi", 0), refused, answer("error", "the run was cancelled")]).map((r) => r.kind), ["user_message"], "no request, no error row, no usage row");
  const started = { kind: REQUEST_STARTED, data: {} };
  const a = assistant([{ type: "text", text: "a" }], 0);
  const rows = timelineOf([user("hi", 0), started, a, refused, answer("error", "the run was cancelled")]);
  assert.deepEqual(rows.at(-1).usage, { usd: 0.01, requests: 1 });
  assert.ok(!rows.some((r) => r.kind === "error"));
  // A real failure after it still counts and shows.
  assert.equal(timelineOf([started, answer("error", "overloaded")]).filter((r) => r.kind === "error").length, 1);
});

test("cost: a request cut before its end makes the sum unknown, never $0, with or without the usage its stream had reported", () => {
  const done = assistant([{ type: "text", text: "a" }], 0);
  // The Responses API reports usage only at its end, so a cut stream leaves pi's zero usage, priced $0.
  const cut = assistant([], 1, { stopReason: "aborted", usage: { input: 0, output: 0, cost: { total: 0 } } });
  // Anthropic's message_start reports the input and the first output token; the rest never came.
  const partial = assistant([{ type: "text", text: "Half an ans" }], 1, { stopReason: "aborted", usage: { input: 900, output: 1, cost: { total: 0.0027 } } });
  for (const [name, aborted] of [["no usage", cut], ["partial usage", partial]]) {
    const usage = timelineOf([done, aborted]).at(-1);
    assert.equal(usage.summary, "Cost so far: $0.0100 known, 1 not priced, over 2 model requests", name);
    assert.deepEqual(usage.usage, { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, name);
    // A later request that completes does not make it known again.
    assert.equal(timelineOf([done, aborted, assistant([{ type: "text", text: "b" }], 2)]).at(-1).usage.usd, null, name);
  }
  // Completed requests alone still sum to the cent.
  assert.deepEqual(timelineOf([done, assistant([call("c1", "read")], 1), assistant([{ type: "text", text: "b" }], 2)]).at(-1).usage, { usd: 0.03, requests: 3 });
});

test("an unknown entry kind and an unknown event are skipped, never thrown on", () => {
  const entries = [custom("app.note", { text: "opened a file" }), { kind: "x" }, { nope: 1 }, user("hi", 0)];
  assert.deepEqual(summaries(timelineOf(entries)), ["You: hi"]);
  const reducer = timelineReducer();
  reducer.apply([{ type: "future_event", x: 1 }, { type: "entry_appended", entry: entries[0] }, { type: "entry_appended", entry: 7 }, { type: "message_end", entry: entries[3] }]);
  assert.deepEqual(summaries(reducer.rows()), ["You: hi"]);
});

test("a tool result that asks the person to sign in is a waiting row", () => {
  const rows = timelineOf([
    assistant([call("s", "request_sign_in", { reason: "Sign in to the supplier portal" })], 0),
    result("s", "request_sign_in", "Waiting for the person.", 1),
  ]);
  assert.deepEqual(rows.filter((r) => r.kind === "waiting").map((r) => r.summary), ["Waiting for you: Sign in to the supplier portal"]);
  assert.match(text(rows), /Asked you to sign in +ok\n.{8}  Waiting for you: Sign in to the supplier portal$/);
});

test("a hand-over entry gives waiting, then the person's answer, and keeps only a session tag", () => {
  const rows = timelineOf([
    custom("agent.handover", { state: "waiting", reason: "sign in on the live browser", session: "ar-ref-12-1" }),
    custom("agent.handover", { state: "done", session: "ar-ref-12-1" }),
    custom("agent.handover", { state: "declined", session: "https://live.example/view?token=abc" }),
  ]);
  assert.deepEqual(rows.map((r) => [r.kind, r.summary, r.session]), [
    ["waiting", "Waiting for you: sign in on the live browser", "ar-ref-12-1"],
    ["user_message", "You signed in", "ar-ref-12-1"],
    ["user_message", "You declined to sign in", undefined],
  ]);
});

test("no row holds a live-view URL, a context id or a cookie, whatever a session change carries", () => {
  const secrets = ["browserbase.com/devtools", "LIVETOKEN123", "ctx_secret_abc", "SECRETCOOKIE", "wss://connect"];
  const liveView = "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.browserbase.com/debug/bbs-1/devtools/page/LIVETOKEN123&token=LIVETOKEN123";
  const sessionData = { state: "live", liveViewUrl: liveView, contextId: "ctx_secret_abc", cookies: [{ name: "sid", value: "SECRETCOOKIE" }], url: liveView };
  const entries = [
    user("Log in", 0),
    custom("browser.session", sessionData),
    custom("agent.handover", { state: "waiting", reason: "sign in", session: liveView }),
    assistant([call("r", "browser_relaunch", { verified: true })], 1),
    result("r", "browser_relaunch", '{"ok":true,"session":"bbs-1","verified":true}', 2),
    assistant([call("b", "browser_release")], 3),
    result("b", "browser_release", '{"ok":true,"released":true,"session_id":"bbs-1"}', 4),
  ];
  const reducer = timelineReducer({ conversationId: 1 });
  reducer.apply([{ type: "snapshot", entries: entries.slice(0, 3), nestedTools: [], inbox: [], agent: { model: { provider: "p", modelId: "m" } } }]);
  reducer.apply([
    { type: "entry_appended", entry: entries[1] },
    { type: "tool_execution_update", toolCallId: "r", toolName: "browser_relaunch", details: sessionData },
    { type: "agent_changed", agent: { model: { provider: "p", modelId: "m2" } } },
    ...entries.slice(3).map((entry) => ({ type: "message_end", entry })),
  ]);
  for (const rows of [timelineOf(entries), reducer.rows()]) {
    const all = JSON.stringify(rows);
    for (const secret of secrets) assert.ok(!all.includes(secret), `a row holds ${secret}`);
    assert.ok(rows.some((r) => r.summary === "Released the browser session"));
  }
});

test("the stream: a partial is a live row, and the committed entry replaces it", () => {
  const reducer = timelineReducer({ conversationId: 1 });
  reducer.apply([{ type: "message_start", message: { role: "assistant", content: [] } }]);
  const first = reducer.apply([{ type: "message_update", usage: {}, changes: [
    { type: "thinking_start", contentIndex: 0, block: { type: "thinking", thinking: "" } },
    { type: "thinking_delta", contentIndex: 0, delta: "Checking the page. " },
    { type: "text_start", contentIndex: 1, block: { type: "text", text: "" } },
    { type: "text_delta", contentIndex: 1, delta: "Opening" },
  ] }]);
  assert.deepEqual(first.rows.map((r) => [r.id, r.summary]), [["1:live:thinking", "Thinking: Checking the page."], ["1:live:text_block", "Opening"]]);
  const more = reducer.apply([{ type: "message_update", usage: {}, changes: [{ type: "text_delta", contentIndex: 1, delta: " the portal." }] }]);
  assert.equal(more.rows.length, 1);
  assert.equal(more.rows[0].seq, first.rows[1].seq);
  assert.equal(more.rows[0].text, "Opening the portal.");
  const done = reducer.apply([{ type: "message_end", entry: assistant([{ type: "thinking", thinking: "Checking the page. " }, { type: "text", text: "Opening the portal." }, call("c", "read", { path: "a" })], 0) }]);
  assert.deepEqual(done.drop.sort(), ["1:live:text_block", "1:live:thinking"]);
  assert.ok(done.rows.some((r) => r.kind === "thinking" && !r.id.includes("live")));
  assert.ok(!reducer.rows().some((r) => r.id.includes("live")));
});

test("a call that ended with no entry is interrupted; so is one still open when the run ends", () => {
  const reducer = timelineReducer({ conversationId: 1 });
  reducer.apply([
    { type: "message_end", entry: assistant([call("a", "bash", { command: "sleep 9" }), call("b", "read", { path: "x" })], 0) },
    { type: "tool_execution_end", toolCallId: "a", toolName: "bash" },
  ]);
  assert.deepEqual(lines(reducer.rows()).map(norm), ["Ran 2 tools", "  Ran `sleep 9` interrupted", "  Read x running"]);
  reducer.apply([{ type: "run_end", inputs: [] }]);
  assert.deepEqual(lines(reducer.rows()).map(norm), ["Ran 2 tools", "  Ran `sleep 9` interrupted", "  Read x interrupted", "Run finished"]);
  const stored = timelineOf([assistant([call("a", "read", { path: "x" })], 0)], { settled: true });
  assert.match(text(stored), /Read x +interrupted/);
  assert.match(text(timelineOf([assistant([call("a", "read", { path: "x" })], 0)])), /Read x +running/);
});

test("a call an earlier process left open is interrupted in its place: the answer a later process gave after it stays the last row", () => {
  // The store a relaunched run's process opens: a write a stop cut off (w3, no result), then this process's own calls and its answer.
  const entries = [
    user("Write the files.", 0),
    assistant([call("w1", "write", { path: "one.md" })], 1), result("w1", "write", "ok", 2),
    assistant([call("w3", "write", { path: "three.md" })], 3),
    assistant([call("w4", "write", { path: "three.md" })], 4), result("w4", "write", "ok", 5),
    assistant([{ type: "text", text: "All files exist." }], 6),
  ];
  const rest = (rows) => rows.filter((r) => r.kind !== "usage" && r.kind !== "phase");
  const placed = (rows) => {
    const at = rows.findIndex((r) => r.id.endsWith(":interrupted:w3"));
    assert.ok(at > 0, "the cut call reads interrupted");
    assert.deepEqual([rows[at - 1].kind, rows[at - 1].tool_use_id], ["tool_use", "w3"], "right after its call");
    assert.equal(rows.at(-1).kind, "final_answer", "the answer is still the last row");
  };
  // Live: the next process's turn ends, which interrupts every call still open.
  const reducer = timelineReducer({ conversationId: 1 });
  reducer.apply([{ type: "snapshot", entries }, { type: "run_start", inputs: [] }]);
  reducer.apply([{ type: "run_end", inputs: [] }]);
  placed(rest(reducer.rows()));
  // Stored: the settled read interrupts it too.
  placed(rest(timelineOf(entries, { settled: true })));
});

test("a result stored before its call (a harness that wrote it first) reads as that call's: right after it, with its label, once, and the call never reads interrupted", () => {
  // Two calls in one answer; the first one's result was stored before the answer that holds both.
  const entries = [
    user("Write the files.", 0),
    result("w1", "write", "Successfully wrote a.md", 1),
    assistant([call("w1", "write", { path: "a.md", content: "alpha" }), call("w2", "write", { path: "b.md", content: "beta" })], 2),
    result("w2", "write", "Successfully wrote b.md", 3),
    assistant([{ type: "text", text: "Wrote both." }], 4),
  ];
  const placed = (rows) => {
    const shown = JSON.stringify(rows.map((r) => [r.id, r.kind, r.summary]));
    assert.deepEqual(rows.filter((r) => r.id.includes(":interrupted:")), [], `no call reads interrupted: ${shown}`);
    for (const [id, file] of [["w1", "a.md"], ["w2", "b.md"]]) {
      const use = rows.findIndex((r) => r.kind === "tool_use" && r.tool_use_id === id);
      const results = rows.filter((r) => r.kind === "tool_result" && r.tool_use_id === id);
      assert.equal(results.length, 1, `${id}: one result: ${shown}`);
      assert.ok(use >= 0 && rows.indexOf(results[0]) === use + 1, `${id}: its result right after its call: ${shown}`);
      assert.match(results[0].summary, new RegExp(file.replace(".", "\\.")), `${id}: its result names ${file}: ${shown}`);
      assert.equal(results[0].tool_status, "success", shown);
    }
    assert.equal(rows.filter((r) => r.kind !== "usage" && r.kind !== "phase").at(-1).kind, "final_answer", shown);
  };
  // Stored: the settled read.
  placed(timelineOf(entries, { settled: true }));
  // Live: the same store as a snapshot, then a turn that starts and ends.
  const reducer = timelineReducer({ conversationId: 1 });
  reducer.apply([{ type: "snapshot", entries }, { type: "run_start", inputs: [] }]);
  reducer.apply([{ type: "run_end", inputs: [] }]);
  placed(reducer.rows());
});

test("waits: a retry, a poll and a queue are live rows that clear", () => {
  const reducer = timelineReducer({ conversationId: 1, now: () => 1_000 });
  const rows = (events) => summaries(reducer.apply(events).rows);
  assert.deepEqual(rows([{ type: "auto_retry_start", attempt: 2, at: 9_000, errorMessage: "rate limited\nretry" }]), ["Retrying in 8 s (attempt 2): rate limited"]);
  assert.deepEqual(rows([{ type: "inbox_update", items: [{}, {}] }]), ["2 messages queued"]);
  assert.deepEqual(rows([{ type: "deferred_poll", pollAt: 4_000 }]), ["Waiting for the model provider (next check in 3 s)"]);
  assert.deepEqual(reducer.apply([{ type: "auto_retry_end", attempt: 2 }, { type: "inbox_update", items: [] }]).drop.sort(), ["1:waiting:queue", "1:waiting:retry"]);
  assert.deepEqual(summaries(reducer.rows()), ["Waiting for the model provider (next check in 3 s)"]);
});

test("compaction, a failed task and a changed model are phase and error rows", () => {
  const reducer = timelineReducer({ conversationId: 1 });
  reducer.apply([{ type: "snapshot", entries: [], agent: { model: { provider: "p", modelId: "m1" } } }]);
  const start = reducer.apply([{ type: "compaction_start", taskId: 4, reason: "threshold", blocking: false }]);
  assert.deepEqual(summaries(start.rows), ["Summarizing older context"]);
  const end = reducer.apply([{ type: "compaction_end", taskId: 4, reason: "threshold", error: "provider down" }, { type: "task_failed", taskId: 9, kind: "tool", message: "boom" }, { type: "agent_changed", agent: { model: { provider: "p", modelId: "m2" } } }]);
  assert.deepEqual(end.drop, ["1:compaction:4"]);
  assert.deepEqual(summaries(end.rows), ["Compaction failed: provider down", "Task failed: boom", "Model changed to p/m2"]);
});

test("a snapshot rebuilds from its entries and drops what it no longer holds", () => {
  const entries = [user("one", 0), assistant([{ type: "text", text: "two" }], 1)];
  const reducer = timelineReducer();
  reducer.apply(entries.map((entry) => ({ type: "message_end", entry })));
  const before = reducer.rows().map((r) => r.id);
  const out = reducer.apply([{ type: "snapshot", entries: entries.slice(0, 1) }]);
  assert.deepEqual(out.rows.map((r) => r.summary), ["You: one"]);
  assert.deepEqual(out.drop.sort(), before.filter((id) => id !== out.rows[0].id).sort());
});

test("isLive tells a live row (a phase the events made) from a committed one (an entry's)", () => {
  const reducer = timelineReducer();
  reducer.apply([{ type: "run_start" }, { type: "message_end", entry: user("one", 0) }]);
  const rows = reducer.rows();
  const phase = rows.find((r) => r.kind === "phase");
  const message = rows.find((r) => r.kind === "user_message");
  assert.equal(reducer.isLive(phase.id), true);
  assert.equal(reducer.isLive(message.id), false);
});

test("a host labels its own tools; agent_label names the conversation", () => {
  registerLabel("ati_search", (args) => `Searched for ${args.query}`, { many: (n) => `Searched ${n} times`, subject: (input) => input ?? undefined });
  const rows = timelineOf([
    assistant([call("a", "ati_search", { query: "acme ltd" }), call("b", "ati_search", { query: "acme plc" }), call("c", "custom_tool", {})], 0),
    result("a", "ati_search", "x", 1), result("b", "ati_search", "y", 1), result("c", "custom_tool", "z", 1),
  ], { agentLabel: (conv) => `agent ${conv}`, labels: { custom_tool: () => "Did the custom thing" } });
  assert.ok(rows.every((r) => r.agent_label === "agent 1"));
  assert.deepEqual(lines(rows).map(norm), ["Ran 3 tools", "  Searched 2 times: acme ltd, acme plc 2 ok", "  Did the custom thing ok"]);
  assert.equal(timelineOf([assistant([call("a", "mystery")], 0)])[0].summary, "Using tool: mystery");
});

test("a snapshot taken mid-run shows its partial answer, its wait, its queue and its nested calls", () => {
  const reducer = timelineReducer({ conversationId: 1, now: () => 0 });
  const out = reducer.apply([{
    type: "snapshot",
    entries: [assistant([call("p", "codemode", { code: "..." })], 0)],
    generation: { attempt: 2, message: { role: "assistant", content: [{ type: "text", text: "Working on it" }] }, retry: { at: 5_000, error: "overloaded" } },
    inbox: [{ id: 1, mode: "followUp" }],
    nestedTools: [{ callId: "p/1", parentCallId: "p", parentTaskId: 3, taskId: 4, name: "read", status: "running", arguments: { path: "a.md" } }],
    agent: {},
  }]);
  assert.deepEqual(summaries(out.rows).sort(), ["Cost so far: $0.0100 over 1 model request", "Retrying in 5 s: overloaded", "1 message queued", "Working on it", "Read a.md", "Running a script"].sort());
  assert.equal(out.rows.find((row) => row.tool_use_id === "p/1").parent_tool_use_id, "p");
});

test("previews keep a URL's origin, path and query keys; values, fragment and userinfo go", () => {
  const FETCHED = "see (https://y.example/p?sig=SECRET4&n=2#top). Also a=b&c=d stays.";
  const rows = timelineOf([
    assistant([
      call("a", "web_fetch", { url: `https://${userinfo("pw")}@x.example/a/b?token=SECRET1&q=acme&q=more#frag-secret` }),
      call("b", "run", { code: 'await page.goto("https://x.example/login?session=SECRET2&next=/home")' }),
      call("c", "bash", { command: "curl -s 'http://localhost:8080/v1?key=SECRET3' | head" }),
    ], 0),
    result("a", "web_fetch", FETCHED, 1),
    result("b", "run", "url: https://x.example/home?code=SECRET5", 1),
    result("c", "bash", '{"message":"refused https://z.example/e?auth=SECRET6 by the server"}', 1, { isError: true }),
  ]);
  const byId = (id) => rows.find((row) => row.tool_use_id === id && row.kind === "tool_use");
  assert.equal(byId("a").tool_input_preview, "https://x.example/a/b?token=\u2026&q=\u2026");
  assert.equal(byId("b").tool_input_preview, 'await page.goto("https://x.example/login?session=\u2026&next=\u2026")');
  assert.equal(byId("c").tool_input_preview, "curl -s 'http://localhost:8080/v1?key=\u2026' | head");
  const results = rows.filter((row) => row.kind === "tool_result");
  assert.equal(results[0].tool_result_preview, "see (https://y.example/p?sig=\u2026&n=\u2026). Also a=b&c=d stays.");
  assert.equal(results[0].tool_result_size_bytes, FETCHED.length);
  assert.equal(results[1].tool_result_preview, "url: https://x.example/home?code=\u2026");
  assert.equal(results[2].summary, "Ran `curl -s 'http://localhost:8080/v1?key=\u2026' | head` failed: refused https://z.example/e?auth=\u2026 by the server");
  const all = JSON.stringify(rows.filter((row) => row.kind !== "user_message"));
  for (const secret of ["SECRET1", "SECRET2", "SECRET3", "SECRET4", "SECRET5", "SECRET6", "frag-secret", userinfo("pw")]) assert.ok(!all.includes(secret), `a row holds ${secret}`);
});

const interruption = "Tool bash was interrupted and may have partially run";
const framed = (message) => `<harness>\n[error] ${message}\n</harness>`;

for (const message of [interruption, "Tool bash was interrupted by a restart and may have partially run"]) {
  for (const output of ["", "first line\nsecond line  "]) {
    test(`Pi preview shows "${message}" ${output ? "after the output" : "alone"}`, () => {
      const entry = result("a", "bash", framed(message), 1, { isError: true });
      if (output) entry.model[0].content.unshift({ type: "text", text: output });
      entry.data = { diagnostics: [{ severity: "error", code: "interrupted", message }] };
      const rows = timelineOf([assistant([call("a", "bash", { command: "make" })]), entry]);
      const row = rows.find((one) => one.kind === "tool_result");
      assert.deepEqual([row.summary, row.tool_status, row.interrupted], ["Ran `make` interrupted", "failed", true]);
      assert.equal(row.tool_result_preview, output ? `${output}\n${message}` : message);
      assert.equal(entry.model[0].content.at(-1).text, framed(message));
    });
  }
}

test("a preview keeps command output, refusals and interruptions without a matching Pi diagnostic", () => {
  const block = framed(interruption);
  const data = { diagnostics: [{ severity: "error", code: "interrupted", message: interruption }] };
  for (const [text, extra, metadata] of [
    [block, {}, data],
    [block, { isError: true, details: { "agentrun.refused": true } }, data],
    ["make failed", { isError: true }],
    [block, { isError: true, details: { "agentrun.interrupted": true } }],
    [framed("printed by the command"), { isError: true }, data],
  ]) {
    const entry = { ...result("a", "bash", text, 1, extra), data: metadata };
    assert.equal(timelineOf([entry]).find((row) => row.kind === "tool_result").tool_result_preview, text);
  }
});

test("a failed call answered only by the harness's diagnostics block is summarized by its error, not by the block's tag", () => {
  const rows = timelineOf([
    assistant([
      call("a", "bash", { command: "true" }),
      call("b", "bash", { command: "ls" }),
      call("c", "read", { path: "a.md" }),
      call("d", "bash", { command: "make" }),
    ], 0),
    result("a", "bash", "<harness>\n[error] Tool bash is not available\n</harness>", 1, { isError: true }),
    result("b", "bash", "<harness>\n[warning] Output truncated: 3 lines, 9 bytes dropped\n[error] Tool call blocked: refused by the permission gate\n</harness>", 1, { isError: true }),
    result("c", "read", "<harness>\n[error]\n</harness>", 1, { isError: true }),
    result("d", "bash", "make: *** No rule to make target\n<harness>\n[error] Command exited with code 2\n</harness>", 1, { isError: true }),
  ]);
  const summary = (id) => rows.find((row) => row.tool_use_id === id && row.kind === "tool_result").summary;
  assert.equal(summary("a"), "Ran `true` failed: Tool bash is not available");
  assert.equal(summary("b"), "Ran `ls` failed: Tool call blocked: refused by the permission gate", "the error, before any warning");
  assert.equal(summary("c"), "Read a.md failed: no detail");
  assert.equal(summary("d"), "Ran `make` failed: make: *** No rule to make target", "a result with output keeps its first line");
  assert.equal(rows.find((row) => row.tool_use_id === "a" && row.kind === "tool_result").tool_result_preview, "<harness>\n[error] Tool bash is not available\n</harness>", "the preview is the result as it is");
});

test("a saved file's phase row carries its path", () => {
  const rows = timelineOf([
    assistant([call("w", "write", { path: "invoices/summary.md", content: "x" }), call("d", "browser_downloads")], 0),
    result("w", "write", "wrote 1 line", 1),
    result("d", "browser_downloads", JSON.stringify({ fetched: [{ name: "INV-1.pdf", path: "downloads/INV-1.pdf", sizeBytes: 9, sha256: "00" }], already_fetched: [], skipped: [] }), 2),
  ]);
  const saved = rows.filter((row) => row.kind === "phase" && row.path !== undefined);
  assert.deepEqual(saved.map((row) => [row.summary, row.path]), [["Saved invoices/summary.md", "invoices/summary.md"], ["Saved downloads/INV-1.pdf", "downloads/INV-1.pdf"]]);
  assert.ok(rows.filter((row) => row.kind !== "phase" || !row.summary.startsWith("Saved")).every((row) => !("path" in row)));
});

test("calls nested three levels deep all show, each under its own parent", () => {
  const reducer = timelineReducer({ conversationId: 1 });
  const start = (id, parent, name, args) => ({ type: "tool_execution_start", toolCallId: id, toolName: name, args, parentToolCallId: parent });
  const end = (id, parent, name, output) => ({ type: "tool_execution_end", toolCallId: id, toolName: name, parentToolCallId: parent, result: { taskId: 9, isError: false, structuredOutput: output, diagnostics: [] } });
  reducer.apply([{ type: "message_end", entry: assistant([call("a", "codemode", {})], 0) }]);
  reducer.apply([
    start("a/1", "a", "codemode", {}),
    start("a/1/1", "a/1", "read", { path: "deep.md" }),
    end("a/1/1", "a/1", "read", "x"),
    start("a/2", "a", "bash", { command: "ls" }),
    end("a/2", "a", "bash", "y"),
    end("a/1", "a", "codemode", "z"),
    { type: "tool_execution_end", toolCallId: "a", toolName: "codemode", entry: result("a", "codemode", "done", 2) },
  ]);
  assert.deepEqual(lines(reducer.rows()).map(norm), ["Ran a script ok", "  Ran 2 tools", "    Ran a script ok", "      Read deep.md ok", "    Ran `ls` ok"]);
  const [group] = groupTimeline(reducer.rows().filter((row) => row.kind !== "usage"));
  const [round] = group.calls[0].inner;
  assert.deepEqual(round.calls.map((c) => c.use.tool_use_id), ["a/1", "a/2"]);
  assert.deepEqual(round.calls[0].inner[0].calls.map((c) => c.result.tool_use_id), ["a/1/1"]);
});

test("a subagent's subagent shows under the call that spawned it", () => {
  const rows = timelineOf([
    user("Find it", 0),
    assistant([call("sub1", "subagent", { task: "outer" })], 1),
    inConv(assistant([call("sub2", "subagent", { task: "inner" })], 2), 2),
    inConv(assistant([call("k1", "read", { path: "inner.md" })], 3), 3),
    inConv(result("k1", "read", "found", 4), 3),
    inConv(result("sub2", "subagent", "inner done", 5, { details: { conversationId: 3 } }), 2),
    result("sub1", "subagent", "outer done", 6, { details: { conversationId: 2 } }),
  ]);
  assert.deepEqual(lines(rows).map(norm), [
    "You: Find it",
    "Using tool: subagent ok",
    "  Subagent: outer",
    "  Using tool: subagent ok",
    "    Subagent: inner",
    "    Read inner.md ok",
    "    Subagent done: inner done",
    "  Subagent done: outer done",
  ]);
});

test("no URL value from what the model read reaches a row, whichever path wrote it; a user's own message and the agent's own text keep theirs whole", () => {
  const at = (id) => `https://x.example/${id}?token=SECRET${id}`;
  const entries = [
    user(`Open ${at(1)}`, 0),
    assistant([{ type: "thinking", thinking: `I opened https://${userinfo("SECRET2")}@x.example/a?k=SECRET3#SECRET4 and read it.` }, { type: "text", text: `Reading ${at(5)}` }, call("s", "subagent", { task: `Fetch ${at(6)}` }), call("b", "browser_read"), call("r", "request_sign_in", { reason: `Sign in at ${at(7)}` })], 1),
    result("b", "browser_read", `url: https://x.example/p\ntitle: Login ${at(8)}\n---\nbody`, 2),
    result("s", "subagent", `done ${at(9)}`, 3, { details: { conversationId: 2 } }),
    result("r", "request_sign_in", "waiting", 4),
    assistant([], 5, { stopReason: "error", errorMessage: `failed at ${at(10)}` }),
    custom("agent.handover", { state: "waiting", reason: `Sign in at ${at(11)}`, session: "tag-1" }),
    custom("pi.reset", undefined, { model: [{ role: "user", content: `Handoff ${at(12)}` }] }),
    custom("pi.compaction", undefined, { model: [{ role: "user", content: `Summary ${at(13)}` }] }),
    assistant([{ type: "text", text: `The answer is at ${at(14)}.` }], 6),
  ];
  const reducer = timelineReducer({ conversationId: 1 });
  reducer.apply([{ type: "snapshot", entries: entries.slice(0, 2), agent: {} }]);
  reducer.apply([
    ...entries.slice(2).map((entry) => ({ type: "message_end", entry })),
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_update", usage: {}, changes: [{ type: "thinking_delta", contentIndex: 0, delta: `Think ${at(15)}` }, { type: "text_delta", contentIndex: 1, delta: `Say ${at(16)}` }] },
    { type: "tool_execution_start", toolCallId: "s/1", toolName: "browser_read", args: {}, parentToolCallId: "s" },
    { type: "tool_execution_end", toolCallId: "s/1", toolName: "browser_read", parentToolCallId: "s", result: { taskId: 3, isError: false, structuredOutput: `title: ${at(17)}`, diagnostics: [] } },
    { type: "tool_execution_start", toolCallId: "s/2", toolName: "web_fetch", args: { url: at(21) }, parentToolCallId: "s" },
    { type: "auto_retry_start", attempt: 1, at: 0, errorMessage: `limit at ${at(18)}` },
    { type: "task_failed", taskId: 4, kind: "tool", message: `crashed at ${at(19)}` },
    { type: "compaction_end", taskId: 5, reason: "threshold", error: `no summary at ${at(20)}` },
  ]);
  for (const rows of [timelineOf(entries), reducer.rows()]) {
    const [typed] = rows.filter((row) => row.kind === "user_message");
    assert.ok(typed.text.includes("SECRET1"), "the person's own text stays as typed");
    assert.ok(typed.summary.includes(`Open ${at(1)}`), `the person's own summary stays as typed: ${typed.summary}`);
    // The agent's own words (its text before a call, its answer, a live text block) show their URLs whole.
    const own = rows.filter((row) => row.kind === "text_block" || row.kind === "final_answer");
    const said = JSON.stringify(own.map((row) => [row.summary, row.text]));
    for (const id of [5, 14]) assert.ok(said.includes(at(id)), `the agent's own text keeps ${at(id)} whole: ${said}`);
    const rest = JSON.stringify(rows.map((row) => (row === typed ? { ...row, text: null, summary: null } : own.includes(row) ? { ...row, text: null, summary: null } : row)));
    assert.deepEqual(rest.match(/SECRET\d+/g), null);
  }
  const nested = JSON.stringify(reducer.rows());
  for (const id of [17, 21]) assert.ok(nested.includes(`https://x.example/${id}?token=…`), `a nested call's ${id === 17 ? "result" : "args"} keep the URL's path`);
});

test("a provider wait clears when the answer comes, fails, retries, or the run ends", () => {
  const poll = () => {
    const reducer = timelineReducer({ conversationId: 1, now: () => 0 });
    assert.deepEqual(summaries(reducer.apply([{ type: "deferred_poll", pollAt: 3_000 }]).rows), ["Waiting for the model provider (next check in 3 s)"]);
    return reducer;
  };
  const cleared = (events) => poll().apply(events).drop.includes("1:waiting:poll");
  assert.ok(cleared([{ type: "message_end", entry: assistant([{ type: "text", text: "hi" }], 0) }]), "the answer");
  assert.ok(cleared([{ type: "message_start", message: { role: "assistant", content: [] } }]), "the answer starts");
  assert.ok(cleared([{ type: "message_end", entry: assistant([], 0, { stopReason: "error", errorMessage: "boom" }) }]), "the answer is an error");
  assert.ok(cleared([{ type: "auto_retry_start", attempt: 1, at: 1_000, errorMessage: "boom" }]), "a retry");
  assert.ok(cleared([{ type: "task_failed", taskId: 1, kind: "generation", message: "boom" }]), "a failed task");
  assert.ok(cleared([{ type: "run_end", inputs: [] }]), "the run ends");
  const retrying = timelineReducer({ conversationId: 1, now: () => 0 });
  retrying.apply([{ type: "auto_retry_start", attempt: 1, at: 1_000, errorMessage: "boom" }]);
  assert.ok(retrying.apply([{ type: "run_end", inputs: [] }]).drop.includes("1:waiting:retry"), "a retry row does not outlive its run");
});

test("a live thinking summary follows the thinking cap, as a stored one does", () => {
  const options = { conversationId: 1, caps: { thinking: 12 } };
  const reducer = timelineReducer(options);
  const [live] = reducer.apply([{ type: "message_update", usage: {}, changes: [{ type: "thinking_delta", contentIndex: 0, delta: "Checking the page now. More." }] }]).rows;
  assert.equal(live.summary, "Thinking: Checking ...");
  const [stored] = timelineOf([assistant([{ type: "thinking", thinking: "Checking the page now. More." }, call("c", "read", { path: "a" })])], options);
  assert.equal(stored.summary, live.summary);
});

test("a tool result carries the round of its call, and a result with no call id has a null tool_use_id and no round", () => {
  const entries = [assistant([call("c1", "read", { path: "a.md" })]), result("c1", "read", "x"), result(undefined, "read", "orphan")];
  const rows = timelineOf(entries);
  const use = rows.find((row) => row.kind === "tool_use");
  const [paired, orphan] = rows.filter((row) => row.kind === "tool_result");
  assert.equal(typeof use.round, "number");
  assert.deepEqual([paired.tool_use_id, paired.round], ["c1", use.round]);
  assert.deepEqual([orphan.tool_use_id, orphan.round], [null, undefined]);
  assert.equal("round" in orphan, false, "an absent round is not a key");
});

test("web_search reads as a search, in the past tense: the query scrubbed and cut, no query said plainly, and a run of them is one line", () => {
  const rows = timelineOf([
    assistant([call("s1", "web_search", { query: "acme anvils" }), call("s2", "web_search", { query: `see https://x.example/a?token=SECRET9 for ${"details ".repeat(20)}` }), call("s3", "web_search", {})], 0),
    result("s1", "web_search", "3 results", 1), result("s2", "web_search", "3 results", 1), result("s3", "web_search", "3 results", 1),
  ]);
  const [one, two, none] = rows.filter((row) => row.kind === "tool_use").map((row) => row.summary);
  assert.equal(one, 'Searched the web for "acme anvils"');
  assert.match(two, new RegExp('^Searched the web for "see https://x\\.example/a\\?tok' + "en=… for details details"));
  assert.doesNotMatch(two, /SECRET9/);
  assert.ok(two.length <= "Searched the web for \"\"".length + 60, "the query is cut to 60 characters");
  assert.equal(none, "Searched the web");
  assert.equal(rows.filter((row) => row.kind === "tool_result").map((row) => row.summary).join("|"), `${one}: ok|${two}: ok|${none}: ok`);
  const [first] = text(rows).split("\n");
  assert.match(first, /^\S+\s+Searched the web 3 times: "acme anvils", "see https:\/\/x\.example\/a\?token=… for d\.\.\."\s+3 ok$/);
  assert.equal(foldLabel("web_search", [{ input: "a", output: null }]), 'Searched the web 1 times: "a"');
});

test("a host's own step (HOST_PHASE) is one phase row with its summary's first line, cut at the cap, stored and live; with no summary it shows nothing; it is no request and no cost", () => {
  const preparing = "Preparing the box image: pulling debian:bookworm-slim…";
  const entries = [
    assistant([call("t1", "bash", { command: "true" })], 0),
    custom(HOST_PHASE, { summary: preparing }),
    custom(HOST_PHASE, {}),
    result("t1", "bash", "", 0),
    assistant([{ type: "text", text: "done" }], 0),
  ];
  const rows = timelineOf(entries, { settled: true });
  assert.deepEqual(rows.filter((r) => r.kind === "phase").map((r) => r.summary), [preparing], "one row: the one with a summary");
  const phase = rows.findIndex((r) => r.kind === "phase");
  assert.ok(phase > rows.findIndex((r) => r.kind === "tool_use") && phase < rows.findIndex((r) => r.kind === "final_answer"), "in log order");
  assert.equal(rows.at(-1).summary, "Cost so far: $0.0200 over 2 model requests", "no request of its own, no cost");
  const reducer = timelineReducer();
  reducer.apply(entries.map((entry) => ({ type: "entry_appended", entry })));
  assert.deepEqual(reducer.rows().filter((r) => r.kind === "phase").map((r) => r.summary), [preparing], "live, the same row");
  const long = timelineOf([custom(HOST_PHASE, { summary: `${"x".repeat(CAPS.summary + 50)}\nsecond line` })]);
  assert.equal(long[0].summary.length <= CAPS.summary, true, "cut at the cap");
  assert.ok(!long[0].summary.includes("second line"), "its first line only");
});

test("a run's process that opened again after the last one ended unfinished is a row of its own, from its entry: after a crash, or after the server stopped", () => {
  const time = (s) => Date.UTC(2026, 9, 15, 20, 14, 0) + s * 1000;
  const resumed = (after, s) => ({ kind: "agentrun.run_resumed", id: 900 + s, conversationId: 1, data: { generation: 2, after, at: time(s) } });
  const entries = [user("hi", 0), assistant([{ type: "text", text: "a" }], 1), resumed("crash", 5), assistant([{ type: "text", text: "b" }], 6), resumed("server_stop", 9)];
  const rows = timelineOf(entries);
  const marks = (list) => list.filter((r) => r.kind === "phase").map((r) => [r.summary, r.timestamp]);
  assert.deepEqual(marks(rows), [["Resumed after a crash", new Date(time(5)).toISOString()], ["Resumed after the server stopped", new Date(time(9)).toISOString()]], "each at the time its process opened");
  assert.deepEqual(rows.at(-1).usage, { usd: 0.02, requests: 2 }, "a mark is no request");
  const reducer = timelineReducer();
  reducer.apply([{ type: "snapshot", entries }]);
  assert.deepEqual(marks(reducer.rows()), marks(rows), "live, the same rows");
});

test("a message after an adapter turn's end is the person's next message, not a steer: a codex turn stopped right after a tool result", () => {
  const userMessages = (rows) => rows.filter((r) => r.kind === "user_message").map((r) => r.summary);
  const live = (entries) => {
    const reducer = timelineReducer();
    reducer.apply(entries.map((entry) => ({ type: "entry_appended", entry })));
    return reducer.rows();
  };
  // A turn on another harness ends with serve's turn end on the root ("adapter.turn_end"); its last round's tool ran to
  // the end, and no request was in flight when the stop came.
  const entries = [
    user("Write five files", 0),
    assistant([call("a", "write", { path: "a.md" })], 1),
    result("a", "write", "ok", 2),
    custom("adapter.turn_end", { key: "s", status: "interrupted", answer: null, cost: "booked" }),
    user("Go on.", 3),
  ];
  assert.deepEqual([userMessages(timelineOf(entries)), userMessages(live(entries))], [["You: Write five files", "You: Go on."], ["You: Write five files", "You: Go on."]]);
});

test("a waiting row's words are the host's redact's: a browser hand-over's reason and request_sign_in's, settled and live, never a held value in the clear", () => {
  // A value the host holds, made here (no real key).
  const held = ["held", "value", "for", "this", "test"].join("-");
  const redact = (text) => text.replaceAll(held, "[redacted]");
  const entries = [
    assistant([call("r", "request_sign_in", { reason: `Sign in with ${held}` })], 0),
    result("r", "request_sign_in", "waiting", 1),
    custom("agent.handover", { state: "waiting", reason: `Use ${held} to sign in`, session: "tag-1" }),
  ];
  const reducer = timelineReducer({ conversationId: 1, redact });
  reducer.apply([{ type: "snapshot", entries: entries.slice(0, 1), agent: {} }]);
  reducer.apply(entries.slice(1).map((entry) => ({ type: "message_end", entry })));
  for (const rows of [timelineOf(entries, { redact }), reducer.rows()]) {
    const waiting = rows.filter((row) => row.kind === "waiting");
    assert.deepEqual(waiting.map((row) => row.summary), ["Waiting for you: Sign in with [redacted]", "Waiting for you: Use [redacted] to sign in"]);
    assert.ok(!JSON.stringify(rows).includes(held), "no held value in any row");
  }
});

test("a computer call in words, as the run page and a movie's caption say it: the app by its name, each step's element and chord, a wait, a failure", () => {
  const at = "2026-11-14T12:00:00.000Z";
  const call = (fields) => ({ started_at: at, ok: true, ms: 5, ...fields });
  assert.deepEqual([
    call({ method: "apps.launch", app: "com.apple.TextEdit" }),
    call({ method: "apps.launch", app: "com.apple.systempreferences" }),
    call({ method: "ui.observe", app: "com.apple.iCal" }),
    call({ method: "ui.act", app: "com.apple.TextEdit", steps: [{ do: "key", keys: "super+a" }, { do: "type", on: { role: "textbox", name: "Pears: 41" } }, { do: "key", keys: "super+s" }] }),
    call({ method: "ui.act", steps: [{ do: "press", on: { role: "button", name: "Save" } }, { do: "click", on: { role: "generic" } }, { do: "key" }, { do: "nav", nav: "back" }, { do: "press", error: "stale" }] }),
    call({ method: "ui.act", app: "com.apple.Notes", steps: [], expect: "unmet" }),
    call({ method: "ui.act", ok: false, code: "denied" }),
    call({ method: "screen.shot" }),
    call({ method: "ui.act", steps: [{ do: "key", keys: "enter" }, { do: "key", keys: "ctrl+shift+t" }, { do: "key", keys: "shift+tab" }] }),
    // ⌃ chords as pressed: what one does depends on the computer (on a Mac ⌃A goes to the line's start, elsewhere it
    // selects all), and the record does not say which computer it was.
    call({ method: "ui.act", steps: [{ do: "key", keys: "ctrl+a" }, { do: "key", keys: "ctrl+s" }] }),
  ].map(callWords), [
    "Opened TextEdit",
    "Opened System Settings",
    "Looked at Calendar",
    "Selected all (⌘A), typed into the text box “Pears: 41”, saved (⌘S)",
    // The refused fifth step is said; the one between is counted.
    "Pressed “Save”, clicked the element, pressed a key, +1 more, could not press an element",
    "Waited for Notes (not seen)",
    "Could not act on the computer",
    "Took a screenshot",
    "Pressed Return, pressed ⌃⇧T, pressed ⇧Tab",
    "Pressed ⌃A, pressed ⌃S",
  ]);
  assert.equal(callWords(call({ method: "ui.act", steps: [{ do: "nav", nav: "back" }, { do: "press", error: "stale" }] })), "Went back, could not press an element");
});

test("a command at work says so, and says what it ran once its result is in or it was cut off", () => {
  const summaryOf = (rows) => rows.filter((r) => r.kind === "tool_use").map((r) => r.summary);
  const asked = assistant([call("a", "bash", { command: "npm test" }), call("b", "codemode", { code: "1" }), call("c", "bash", { command: "make" }), call("d", "read", { path: "x" })], 0);
  assert.deepEqual(summaryOf(timelineOf([asked])), ["Running `npm test`", "Running a script", "Running `make`", "Read x"]);
  const ended = [asked, result("a", "bash", "ok", 60), result("b", "codemode", "2", 61)];
  assert.deepEqual(summaryOf(timelineOf(ended)), ["Ran `npm test`", "Ran a script", "Running `make`", "Read x"]);
  const settled = timelineOf(ended, { settled: true });
  assert.deepEqual(summaryOf(settled), ["Ran `npm test`", "Ran a script", "Ran `make`", "Read x"]);
  assert.equal(settled.find((r) => r.interrupted)?.summary, "Ran `make` interrupted");

  // Live, a client that keeps the rows it was given gets the call's row again with its new words, under the same id.
  const reducer = timelineReducer({ conversationId: 1 });
  const first = reducer.apply([{ type: "message_end", entry: asked }]).rows.find((r) => r.tool_use_id === "c");
  assert.equal(first.summary, "Running `make`");
  const then = reducer.apply([{ type: "tool_execution_end", toolCallId: "c", toolName: "bash" }]).rows;
  assert.deepEqual(then.filter((r) => r.tool_use_id === "c").map((r) => [r.kind, r.id === first.id, r.summary]), [["tool_use", true, "Ran `make`"], ["tool_result", false, "Ran `make` interrupted"]]);
});
