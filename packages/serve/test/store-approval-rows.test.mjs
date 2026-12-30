// A call that waited for a person's approval reads in order over the one store (run-timeline-served.ts, the Timeline
// GET /runs/{id}/timeline serves): the call
// held, then the approval row, then what came of it, from the run's agentrun.ask and agentrun.answer entries, as the
// file-backed path reads it (runs.ts withApprovals). A Deny's words are "You declined <tool>[: <note>]", an Allow's note is
// shown nowhere (as on main), and an empty result reads "(no output)". The runner writes an answer as { callId, approved, note? }.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn, T0 } from "./store-helpers.mjs";

const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
/** The run's Timeline rows as GET /runs/{id}/timeline serves them. */
const timelineOverStore = (store, runId, deps) => servedTimelineRows({ ...deps, keyEnv: () => ({}) }, store, runId, context);
const { outcomeShows, withApprovalRows } = await import("../dist/run-view.js");
const { ChangeClock, RowLog } = await import("../dist/rows.js");

const iso = (ms) => new Date(ms).toISOString();
const ROOT = 1;
/** A held value the run's redactor cuts: built at run time, never a literal. */
const HELD = ["held", "value", "x".repeat(24)].join("-");
const deps = { origin: "https://run.test", serverSecrets: () => [HELD] };

/** A run whose journal holds, for each call in `calls`, the model's call, the gate's ask, and, if answered, the answer and
 *  the call's result; then the model's last word. Answered calls run in place (the runner's way), so the result is real. */
async function runWith(t, calls, { ended = true } = {}) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "A" }, { id: "rev-1", kind: "agentic", body: { instructions: "Fetch." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Fetch it." } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const j = store.journal(claim);
  const writes = [{ type: "conversation", value: { id: ROOT } }];
  const add = async (entry) => writes.push({ type: "entry", value: { id: await j.mintId(), conversationId: ROOT, ...entry } });
  await add({ kind: "pi.user", model: [{ role: "user", content: "Fetch it.", timestamp: T0 }] });
  let at = T0 + 1_000;
  for (const call of calls) {
    await add({ kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: call.id, name: call.tool, arguments: call.args }], timestamp: (at += 100) }] });
    await add({ kind: "agentrun.ask", data: { callId: call.id, tool: call.tool, args: call.args, requestedAt: iso((at += 100)) } });
    if (!call.answer) continue;
    await add({ kind: "agentrun.answer", data: { callId: call.id, approved: call.answer.approved, ...(call.answer.decision ? { decision: call.answer.decision } : {}), ...(call.answer.note !== undefined ? { note: call.answer.note } : {}), ...(call.answer.by ? { by: call.answer.by } : {}), ...(call.answer.superseded ? { superseded: call.answer.superseded } : {}) } });
    await add({ kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: call.id, toolName: call.tool, content: [{ type: "text", text: call.result.text }], isError: call.result.isError, ...(call.result.details ? { details: call.result.details } : {}), timestamp: (at += 100) }] });
  }
  if (ended) await add({ kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], timestamp: (at += 100) }] });
  await commitWrites(j, writes, context);
  if (ended) await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "done", endedAt: at + 100 });
  else await store.runs.update(claim, { state: "parked" });
  return store;
}

const fetchCall = (id, answer, result) => ({ id, tool: "web_fetch", args: { url: "https://example.test" }, ...(answer ? { answer, result } : {}) });
/** The rows of call `id`, then its approval row and the row after its own rows: what a person reads for that call. */
function readFor(rows, id) {
  // The call's own rows: its call's and its result's (the approval row carries the call's id too, as runs.ts's does, and
  // sits between them).
  const own = rows.filter((row) => row.tool_use_id === id && (row.kind === "tool_use" || row.kind === "tool_result"));
  const asked = rows.find((row) => row.tool_use_id === id && row.kind === "tool_approval_requested");
  const last = rows.indexOf(own.at(-1));
  return { own: own.map((row) => [row.kind, row.summary]), after: [asked, rows[last + 1]] };
}

test("an allowed call reads what it did, then your approval, then that it ran; a note sent with the allow is shown nowhere", async (t) => {
  const store = await runWith(t, [fetchCall("c1", { approved: true, note: "only the home page" }, { text: "fetched", isError: false })]);
  const rows = await timelineOverStore(store, "run-1", deps);
  const { own, after } = readFor(rows, "c1");
  assert.deepEqual(own, [["tool_use", "Fetched example.test"], ["tool_result", "Fetched example.test: ok (ran once you allowed it)"]], JSON.stringify(rows.map((r) => [r.kind, r.summary])));
  assert.deepEqual([after[0]?.kind, after[0]?.summary], ["tool_approval_requested", 'Asked your approval: web_fetch {"url":"https://example.test"}']);
  assert.deepEqual([after[1]?.kind, after[1]?.origin, after[1]?.summary], ["phase", "server", "AgentRun: web_fetch ran once you allowed it; its result went to the agent"]);
  assert.equal(JSON.stringify(rows).includes("only the home page"), false, "the allow's note is on no row");
  assert.equal(after[1]?.text, "web_fetch ran once you allowed it. Its result:\nfetched");
});

test("an allowed call whose result is empty says it gave no output, never 'Its result:' and nothing", async (t) => {
  const store = await runWith(t, [fetchCall("c1", { approved: true }, { text: "", isError: false })]);
  const { after } = readFor(await timelineOverStore(store, "run-1", deps), "c1");
  assert.equal(after[1]?.summary, "AgentRun: web_fetch ran once you allowed it; its result went to the agent");
  assert.equal(after[1]?.text, "web_fetch ran once you allowed it. Its result: (no output)");
  assert.equal(outcomeShows("bash", { decision: "allow" }, "  \n", false), "bash ran once you allowed it. Its result: (no output)");
  assert.equal(outcomeShows("bash", { decision: "allow" }, "boom", true), "bash ran once you allowed it, and failed. Its result:\nboom");
});

test("a denied call reads held, then your approval, then 'You declined <tool>: <note>', one colon; no note ends with a period", async (t) => {
  const refusal = "The user denied this web_fetch call. It was not run: nothing was sent and nothing was charged. Reason: use scratch instead";
  const store = await runWith(t, [fetchCall("c1", { approved: false, note: "use scratch instead" }, { text: refusal, isError: true }), fetchCall("c2", { approved: false }, { text: "The user denied this web_fetch call.", isError: true })]);
  const rows = await timelineOverStore(store, "run-1", deps);
  const one = readFor(rows, "c1");
  assert.deepEqual(one.own.map(([, s]) => s), ["Held for your approval", "Held for your approval"]);
  assert.equal(one.after[0]?.summary, 'Asked your approval: web_fetch {"url":"https://example.test"}');
  assert.equal(one.after[1]?.summary, "AgentRun: You declined web_fetch: use scratch instead");
  assert.equal(one.after[1]?.text, `You declined web_fetch.\n${refusal}`);
  assert.equal(readFor(rows, "c2").after[1]?.summary, "AgentRun: You declined web_fetch.");
  assert.equal(rows.some((row) => /:saved:/.test(row.id)), false, "no Saved row for a call that never ran");
});

test("an allowed call that ran shows its outcome like any call, plus that it ran once you allowed it; never 'Held for your approval'", async (t) => {
  const store = await runWith(t, [fetchCall("c1", { approved: true }, { text: "fetched the page", isError: false }), fetchCall("c2", { approved: true, by: "setting" }, { text: "fetched again", isError: false })]);
  const rows = await timelineOverStore(store, "run-1", deps);
  const shown = JSON.stringify(rows.map((r) => [r.kind, r.summary, r.tool_status]));
  for (const [id, words] of [["c1", "ran once you allowed it"], ["c2", "ran, as its setting allows it"]]) {
    const own = rows.filter((row) => row.tool_use_id === id && (row.kind === "tool_use" || row.kind === "tool_result"));
    assert.equal(own.some((row) => row.summary === "Held for your approval"), false, `${id}: ${shown}`);
    const result = own.find((row) => row.kind === "tool_result");
    // The rows the timeline gives any call that ran, its status kept, and the words of how it came to run.
    assert.equal(own.find((row) => row.kind === "tool_use")?.summary, "Fetched example.test", `${id}: ${shown}`);
    assert.equal(result?.tool_status, "success", `${id}: ${shown}`);
    assert.equal(result?.summary, `Fetched example.test: ok (${words})`, `${id}: ${shown}`);
  }
});

test("a call allowed by the person, its tool set to deny on this server before it ran: every row says it was refused by that deny, and the person's allow shows", async (t) => {
  const refusal = "Permission denied: web_fetch is set to deny on this server. It was not run: nothing was sent and nothing was charged. Don't retry it.";
  const store = await runWith(t, [
    fetchCall("c1", { approved: false, decision: "deny", by: "setting", superseded: { decision: "allow", answeredAt: iso(T0 + 5_000) } }, { text: refusal, isError: true, details: { "agentrun.refused": true } }),
    fetchCall("c2", { approved: false, decision: "deny", by: "setting" }, { text: refusal, isError: true, details: { "agentrun.refused": true } }),
  ]);
  const rows = await timelineOverStore(store, "run-1", deps);
  const shown = JSON.stringify(rows.map((r) => [r.kind, r.summary]));
  assert.equal(/ended while it waited|Withdrawn|Held for your approval/.test(shown), false, shown);
  const one = readFor(rows, "c1");
  assert.deepEqual(one.own.map(([, s]) => s), ["Not run: its tool is now set to deny on this server", "Not run: its tool is now set to deny on this server"], shown);
  assert.equal(one.after[0]?.summary, 'Denied by the tool\'s setting on this server: web_fetch {"url":"https://example.test"}');
  assert.equal(one.after[1]?.summary, "AgentRun: You allowed web_fetch, but it is now set to deny on this server, so it was not run");
  assert.equal(one.after[1]?.text, `You allowed web_fetch, but it is now set to deny on this server, so it was not run.\n${refusal}`);
  assert.equal(readFor(rows, "c2").after[1]?.summary, "AgentRun: web_fetch was not run: it is now set to deny on this server");
  // The refused call's result row reads refused, as any refused call's does.
  assert.equal(rows.find((row) => row.kind === "tool_result" && row.tool_use_id === "c1")?.refused, true, shown);
});

test("a note is redacted whole, its links' query values elided, cut to its first line at 200 code points", async (t) => {
  const note = `use scratch, see https://files.example/doc?si${"g"}=s3cr3tQuery and ${HELD} ${"a".repeat(260)}\nsecond line`;
  const store = await runWith(t, [fetchCall("c1", { approved: false, note }, { text: "refused", isError: true })]);
  const summary = readFor(await timelineOverStore(store, "run-1", deps), "c1").after[1]?.summary ?? "";
  assert.match(summary, new RegExp("^AgentRun: You declined web_fetch: use scratch, see https://files\\.example/doc\\?si" + "g="));
  assert.equal(summary.includes("s3cr3tQuery"), false, summary);
  assert.equal(summary.includes(HELD.slice(0, 12)), false, summary);
  assert.equal(summary.includes("second line"), false);
  assert.ok(Array.from(summary).length <= "AgentRun: You declined web_fetch: ".length + 200, `${Array.from(summary).length}`);
  assert.ok(summary.endsWith("…"));
});

test("a call still waiting reads not run yet, then waiting for your approval, and no outcome", async (t) => {
  const store = await runWith(t, [fetchCall("c1")], { ended: false });
  const rows = await timelineOverStore(store, "run-1", deps);
  const { own, after } = readFor(rows, "c1");
  assert.deepEqual(own, [["tool_use", "Not run yet: it waits for your approval"]]);
  assert.equal(after[0]?.summary, 'Waiting for your approval: web_fetch {"url":"https://example.test"}');
  assert.equal(rows.some((row) => /^AgentRun: /.test(row.summary ?? "")), false);
});

test("an ACP agent's own call reads as its command, newlines kept, or its title: never the gate's JSON, its toolCallId or the agent's own fields", async (t) => {
  // run-adapters-acp's permissionGateCall: acp_<kind>, { title, kind, input, toolCallId }. Antigravity's input names its
  // command (CommandLine) beside its own bookkeeping; Cursor's carries none, so its title says what it runs.
  const command = "cat << 'EOF' > fib.py\ndef fib(n):\n    return n\nEOF";
  const agy = { id: "c1", tool: "acp_execute", args: { title: "Write fib.py", kind: "execute", input: { CommandLine: command, WaitMsBeforeAsync: 500, toolSummary: "write the file" }, toolCallId: "toolu_01abcdef" } };
  const cursor = { id: "c2", tool: "acp_execute", args: { title: "python3 fib.py", kind: "execute", input: null, toolCallId: "toolu_02abcdef" }, answer: { approved: true }, result: { text: "6765", isError: false } };
  const store = await runWith(t, [cursor, agy], { ended: false });
  const rows = await timelineOverStore(store, "run-1", deps);
  const waiting = readFor(rows, "c1").after[0];
  assert.equal(waiting?.summary, `Waiting for your approval: acp_execute ${command}`);
  assert.equal(waiting?.text, command, "the row's text is the command, its newlines kept");
  const asked = readFor(rows, "c2").after[0];
  assert.equal(asked?.summary, "Asked your approval: acp_execute python3 fib.py");
  assert.equal(asked?.text, "python3 fib.py");
  for (const row of [waiting, asked]) assert.doesNotMatch(`${row?.summary}\n${row?.text}`, /toolCallId|toolu_|WaitMsBeforeAsync|toolSummary|CommandLine|\\n|[{}"]/, "no JSON and none of the agent's own fields");
});

test("an ACP agent's call that names no command and no title reads as the agent's own input, never the gate's wrapper", async (t) => {
  const edit = { id: "c1", tool: "acp_edit", args: { kind: "edit", input: { path: "notes.txt", content: `token ${HELD}` }, toolCallId: "toolu_03abcdef" } };
  const store = await runWith(t, [edit], { ended: false });
  const rows = await timelineOverStore(store, "run-1", deps);
  const waiting = readFor(rows, "c1").after[0];
  assert.equal(waiting?.summary, 'Waiting for your approval: acp_edit {"path":"notes.txt","content":"token [redacted]"}');
  assert.equal(waiting?.tool_input_preview, '{"path":"notes.txt","content":"token [redacted]"}');
  assert.doesNotMatch(`${waiting?.summary}\n${waiting?.text}\n${waiting?.tool_input_preview}`, /toolCallId|toolu_|"kind"|"input"/);
});

test("an ACP agent's call to another MCP server reads with that server's name first on its approval row", async (t) => {
  const other = { id: "c1", tool: "acp_other", args: { title: "agentrun-look_up: look_up", kind: "other", input: {}, toolCallId: "toolu_04abcdef", server: "other-mcp" } };
  const store = await runWith(t, [other], { ended: false });
  const rows = await timelineOverStore(store, "run-1", deps);
  const waiting = readFor(rows, "c1").after[0];
  assert.equal(waiting?.summary, 'Waiting for your approval: acp_other Calls MCP server "other-mcp": agentrun-look_up: look_up');
});

test("two approvals in one run each read in order, and reading the rows twice gives the same rows", async (t) => {
  const store = await runWith(t, [fetchCall("c1", { approved: true }, { text: "one", isError: false }), fetchCall("c2", { approved: false, note: "not that page twice" }, { text: "refused", isError: true })]);
  const rows = await timelineOverStore(store, "run-1", deps);
  for (const [id, outcome, ownRows] of [["c1", "AgentRun: web_fetch ran once you allowed it; its result went to the agent", ["Fetched example.test", "Fetched example.test: ok (ran once you allowed it)"]], ["c2", "AgentRun: You declined web_fetch: not that page twice", ["Held for your approval", "Held for your approval"]]]) {
    const { own, after } = readFor(rows, id);
    assert.deepEqual([...own.map(([, s]) => s), after[0]?.kind, after[1]?.summary], [...ownRows, "tool_approval_requested", outcome], id);
  }
  assert.deepEqual(await timelineOverStore(store, "run-1", deps), rows, "the same rows read again");
});

test("the approval row reads when the call was asked and sits above the call's result: the call, your approval, its result, the outcome", async (t) => {
  // runWith's journal for one call: the model's call at T0+1.1s, the gate's ask at T0+1.2s, the call's result at T0+1.3s.
  const asked = iso(T0 + 1_200);
  for (const answer of [{ approved: true }, { approved: false, note: "not that page" }]) {
    const store = await runWith(t, [fetchCall("c1", answer, { text: answer.approved ? "fetched" : "refused", isError: !answer.approved })]);
    const rows = await timelineOverStore(store, "run-1", deps);
    const shown = JSON.stringify(rows.map((r) => [r.kind, r.timestamp, r.summary]));
    const ask = rows.find((row) => row.kind === "tool_approval_requested");
    const result = rows.find((row) => row.kind === "tool_result" && row.tool_use_id === "c1");
    assert.equal(result?.timestamp, iso(T0 + 1_300), shown);
    assert.deepEqual([ask?.timestamp, ask?.created_at], [asked, asked], `the ask's time, never the result's: ${shown}`);
    const at = (row) => rows.indexOf(row);
    const call = rows.find((row) => row.kind === "tool_use" && row.tool_use_id === "c1");
    const outcome = rows.find((row) => row.kind === "phase" && /^AgentRun: /.test(row.summary ?? ""));
    assert.ok(at(call) < at(ask) && at(ask) < at(result) && at(result) < at(outcome), `the call, your approval, its result, the outcome: ${shown}`);
  }
});

test("a parked write that was allowed shows no Saved row: the outcome row says it ran, never the call's own Saved row", async (t) => {
  const write = { id: "w1", tool: "write", args: { path: "hello.txt", content: "hello" }, answer: { approved: true }, result: { text: "Successfully wrote 5 bytes to hello.txt", isError: false } };
  const store = await runWith(t, [write]);
  const rows = await timelineOverStore(store, "run-1", deps);
  assert.deepEqual(rows.filter((row) => /^Saved /.test(row.summary ?? "")).map((row) => row.summary), [], JSON.stringify(rows.map((r) => [r.id, r.kind, r.summary])));
  assert.equal(readFor(rows, "w1").after[1]?.summary, "AgentRun: write ran once you allowed it; its result went to the agent");
});

test("a person's message that declined a waiting call is their own row, their words redacted, between the approval row and the outcome", async (t) => {
  const said = `use the cached copy instead, not ${HELD}`;
  const store = await runWith(t, [fetchCall("c1", { approved: false, note: said, by: "message" }, { text: `The user denied this web_fetch call. Reason: ${said}`, isError: true })]);
  const rows = await timelineOverStore(store, "run-1", deps);
  assert.equal(readFor(rows, "c1").after[0]?.summary.split(":")[0], "Declined by your message");
  const persons = rows.filter((row) => row.kind === "user_message");
  assert.equal(persons.length, 2, JSON.stringify(rows.map((r) => [r.kind, r.summary])));
  assert.equal(persons[0].text, "Fetch it.");
  assert.ok(persons[1].text.startsWith("use the cached copy instead, not "), persons[1].text);
  assert.equal(persons[1]?.summary?.startsWith("You: use the cached copy instead, not "), true, persons[1]?.summary);
  assert.equal(JSON.stringify(persons[1]).includes(HELD.slice(0, 12)), false, "their words go through the run's redactor");
  const ask = rows.findIndex((row) => row.kind === "tool_approval_requested");
  const outcome = rows.findIndex((row) => row.summary === "AgentRun: Your message declined web_fetch.");
  assert.ok(ask < rows.indexOf(persons[1]) && rows.indexOf(persons[1]) < outcome, "between the approval row and the outcome");
});

test("served across reads, a call's approval row stays above the call's result once it ran: the call, your approval, its result, the outcome", () => {
  // The Timeline route keeps the seq each row id was first served with (rows.ts RowLog): the approval row is served while
  // the call waits, before its result row exists. Once the result is in, the approval row still reads above it and the
  // outcome row below it, as the person reads a call: what it was, that it waited, what it gave, what came of it.
  const use = { id: "1:a", kind: "tool_use", tool_use_id: "c1", tool_name: "web_fetch", summary: "Fetching", text: "" };
  const result = { id: "1:b", kind: "tool_result", tool_use_id: "c1", tool_name: "web_fetch", summary: "Fetched: ok", text: "fetched", tool_status: "success" };
  const answer = { id: "1:c", kind: "final_answer", summary: "done", text: "done" };
  const asks = new Map([["c1", { id: "c1", call_id: "c1", tool: "web_fetch", args_json: '{"url":"https://example.test"}', requested_at: "" }]]);
  const same = (text) => text;
  for (const decision of ["allow", "deny"]) {
    const log = new RowLog(new ChangeClock());
    log.sync(withApprovalRows([use], asks, {}, same));
    // A deny's outcome shows at once, before the refusal is the call's result.
    if (decision === "deny") log.sync(withApprovalRows([use], asks, { c1: { decision, answered_at: "" } }, same));
    const rows = withApprovalRows([use, result, answer], asks, { c1: { decision, answered_at: "" } }, same);
    // A pass over its own output gives the same rows: an allowed call's "(ran once you allowed it)" is said once.
    assert.deepEqual(withApprovalRows(rows, asks, { c1: { decision, answered_at: "" } }, same), rows, `${decision}: a second pass`);
    log.sync(rows);
    const read = log.rows().map((row) => `${row.kind}: ${row.summary.split(":")[0]}`);
    // An allowed call that ran reads as any call (what it did, its result); a declined one stays held.
    const own = decision === "allow" ? ["tool_use: Fetching", "tool_result: Fetched"] : ["tool_use: Held for your approval", "tool_result: Held for your approval"];
    assert.deepEqual(read, [own[0], "tool_approval_requested: Asked your approval", own[1], `phase: AgentRun`, "final_answer: done"], `${decision}: ${JSON.stringify(read)}`);
  }
});

test("a park's rows between a call and its result read after your approval: the call, your approval, the keep, the resume, its result", () => {
  // The park writes its keep's row as the call waits, and the resume its computer's ready row at the answer, both before
  // the call's result. The ask came first: a person reads that the run asked, then waited, then went on.
  const use = { id: "1:56:0", kind: "tool_use", tool_use_id: "c1", tool_name: "bash", summary: "Ran a command", text: "" };
  const kept = { id: "1:58", kind: "phase", summary: "The desktop is kept for 10 minutes while you decide.", text: "" };
  const ready = { id: "1:59", kind: "phase", summary: "The desktop is ready: Linux (amd64), from Agent37. It's the same desktop, as the wait left it.", text: "" };
  const result = { id: "1:65", kind: "tool_result", tool_use_id: "c1", tool_name: "bash", summary: "Ran a command: ok", text: "PARKED", tool_status: "success" };
  const asks = new Map([["c1", { id: "c1", call_id: "c1", tool: "bash", args_json: '{"command":"hostname"}', requested_at: "" }]]);
  const answers = { c1: { decision: "allow", answered_at: "" } };
  const same = (text) => text;
  const read = (rows) => rows.map((row) => `${row.kind}: ${row.summary.split(":")[0]}`);
  const order = ["tool_use: Ran a command", "tool_approval_requested: Asked your approval", "phase: The desktop is kept for 10 minutes while you decide.", "phase: The desktop is ready", "tool_result: Ran a command", "phase: AgentRun"];
  assert.deepEqual(read(withApprovalRows([use, kept, ready, result], asks, answers, same)), order, "read at once");
  // Served across reads (rows.ts RowLog): while the call waits, then once it ran.
  const log = new RowLog(new ChangeClock());
  log.sync(withApprovalRows([use, kept], asks, {}, same));
  log.sync(withApprovalRows([use, kept, ready, result], asks, answers, same));
  assert.deepEqual(read(log.rows()), order, "served across reads");
});

test("a denied call's result row alone is marked refused: the approval, the person's message and the outcome rows keep their own status", async (t) => {
  const said = "use the cached copy instead";
  const refused = (text) => ({ text, isError: true, details: { "agentrun.refused": true } });
  const store = await runWith(t, [
    fetchCall("c1", { approved: false, note: "no" }, refused("The user denied this web_fetch call. Reason: no")),
    fetchCall("c2", { approved: false, note: said, by: "message" }, refused(`The user denied this web_fetch call. Reason: ${said}`)),
  ]);
  const rows = await timelineOverStore(store, "run-1", deps);
  const marked = rows.filter((row) => row.refused === true);
  assert.deepEqual(marked.map((row) => row.kind), ["tool_result", "tool_result"], JSON.stringify(rows.map((r) => [r.kind, r.summary, r.refused])));
  for (const id of ["c1", "c2"]) for (const row of readFor(rows, id).after) assert.equal(row.refused, undefined, JSON.stringify(row));
  assert.equal(rows.find((row) => row.summary === `You: ${said}`)?.refused, undefined, "the person's message row");
});

/** The details a host marks a cut call's result with: the process running it ended, or the run's end closed it. */
const CUT = [["failed", { "agentrun.interrupted": true }], [null, { "agentrun.ended-with-run": true }]];
const ALLOWS = [[{ approved: true }, "ran once you allowed it"], [{ approved: true, by: "setting" }, "ran, as its setting allows it"]];

test("an allowed call that was interrupted says so on its outcome row and in the text a person opens, never that it failed or that its result went to the agent", async (t) => {
  for (const [status, details] of CUT) {
    for (const [answer, ran] of ALLOWS) {
      for (const text of ["partial output", ""]) {
        const store = await runWith(t, [fetchCall("c1", answer, { text, isError: true, details })]);
        const rows = await timelineOverStore(store, "run-1", deps);
        const result = rows.find((row) => row.kind === "tool_result" && row.tool_use_id === "c1");
        assert.deepEqual([result?.tool_status, result?.interrupted], [status, true]);
        const outcome = readFor(rows, "c1").after[1];
        assert.equal(outcome?.summary, `AgentRun: web_fetch ${ran}, and was interrupted`);
        assert.equal(outcome?.text, `web_fetch ${ran}, and was interrupted.${text ? ` Its result:\n${text}` : ""}`);
      }
    }
  }
});

test("only a call's own tool_result row is marked interrupted, not the approval or outcome rows made from it, even with no call row", () => {
  const use = { id: "1:a", kind: "tool_use", tool_use_id: "c1", tool_name: "bash", summary: "Ran a command", text: "" };
  const result = { id: "1:b", kind: "tool_result", tool_use_id: "c1", tool_name: "bash", summary: "Ran a command interrupted", text: "", tool_status: "failed", interrupted: true };
  const asks = new Map([["c1", { id: "c1", call_id: "c1", tool: "bash", args_json: '{"command":"hostname"}', requested_at: "" }]]);
  const same = (text) => text;
  // The message that declines a call is made from its result too.
  for (const answer of [{ decision: "allow" }, { decision: "deny", by: "message", note: "no" }]) {
    for (const given of [[use, result], [result]]) {
      const answers = { c1: { answered_at: "", ...answer } };
      const rows = withApprovalRows(given, asks, answers, same);
      const shown = JSON.stringify(rows);
      assert.deepEqual(rows.filter((row) => "interrupted" in row).map((row) => row.kind), ["tool_result"], shown);
      assert.ok(rows.some((row) => row.kind === "tool_approval_requested") && rows.some((row) => row.kind === "phase"), shown);
      assert.deepEqual(withApprovalRows(rows, asks, answers, same), rows, "a second pass");
    }
  }
});

test("an allowed call that failed by itself still reads failed", async (t) => {
  for (const [answer, ran] of ALLOWS) {
    const store = await runWith(t, [fetchCall("c1", answer, { text: "boom", isError: true })]);
    const outcome = readFor(await timelineOverStore(store, "run-1", deps), "c1").after[1];
    assert.equal(outcome?.summary, `AgentRun: web_fetch ${ran}, and failed`);
    assert.equal(outcome?.text, `web_fetch ${ran}, and failed. Its result:\nboom`);
  }
});

test("an allowed call that a person's stop or cancel cut reads as cut, never that it was not run; one the stop came before reads not run", () => {
  const use = { id: "1:a", kind: "tool_use", tool_use_id: "c1", tool_name: "bash", summary: "Ran a command", text: "", tool_status: null };
  const cut = { id: "1:b", kind: "tool_result", tool_use_id: "c1", tool_name: "bash", summary: "Ran a command interrupted", text: "", tool_status: "failed", interrupted: true };
  const { interrupted: _interrupted, ...ended } = cut;
  const never = { ...ended, summary: "Refused: a command", refused: true };
  const asks = new Map([["c1", { id: "c1", call_id: "c1", tool: "bash", args_json: '{"command":"hostname"}', requested_at: "" }]]);
  const same = (text) => text;
  const own = (rows) => rows.filter((row) => row.kind === "tool_use" || row.kind === "tool_result");
  for (const [decision, head, notRun] of [["withdrawn", "Withdrawn when the run was stopped", "Not run: the run was stopped while it waited"], ["canceled", "Withdrawn when the run was cancelled", "Not run: the run was cancelled while it waited"]]) {
    const over = { c1: { decision, answered_at: "", superseded: { decision: "allow", answered_at: "" } } };
    const rows = withApprovalRows([use, cut], asks, over, same);
    assert.deepEqual(own(rows), [use, cut], JSON.stringify(rows));
    assert.ok(rows.find((row) => row.kind === "tool_approval_requested")?.summary.startsWith(`${head}: bash`), JSON.stringify(rows));
    assert.deepEqual(withApprovalRows(rows, asks, over, same), rows, "a second pass");
    // The allow came, the call never began: its result is the refusal.
    assert.deepEqual(own(withApprovalRows([use, never], asks, over, same)).map((row) => row.summary), [notRun, notRun]);
    // No allow was given.
    assert.deepEqual(own(withApprovalRows([use, cut], asks, { c1: { decision, answered_at: "" } }, same)).map((row) => row.summary), [notRun, notRun]);
  }
});
