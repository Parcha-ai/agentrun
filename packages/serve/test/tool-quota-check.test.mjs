// A tool quota's `check` (tool-quotas.ts, toolquotacheck/1): each call the quota covers is put to the launch hook's host
// once it would run, signed as the hook's firings are, with `kind: "tool_check"`, the run's agent, id and labels, the
// tool as its settings key asks it, and the call's arguments (learning-judge.ts). The call runs only on the host's
// allow; a refusal is said in the host's words, and any other answer, or none, refuses the call as unchecked. A refused
// call frees its slot. A call parked for a person is put to the host only once they approve it, so the host never hears
// of a call that does not run. A call no quota checks sends no tool_check. A server with no launch hook has no host
// to ask: it refuses `check` at the start and says so in its capabilities. pi on the faux model against the fake MCP
// server, the host a server on 127.0.0.1 that checks the signature; the gate alone through adapterRunGate on a real
// store. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { putLearning } from "./learn-support.mjs";
import { promoteChecked } from "./learned-workflow-seed-support.mjs";
import { agent, call, clientOwnerSession, follow, serve, whenFree, withEnv } from "./support.mjs";
import { stores } from "./runner-support.mjs";
import { hookServer } from "./trigger-support.mjs";
import { LoopWatch } from "../dist/liveness.js";

const { adapterRunGate } = await import("../dist/runner/adapter-run-spec.js");
const { mintSecret, verify } = await import("../dist/standard-webhooks.js");
const quotas = await import("../dist/tool-quotas.js");
const { LEARNED_WORKFLOW_TOOL } = await import("../dist/learned-workflow.js");

const FAUX_CALLS = new URL("./fixtures/faux-email.mjs", import.meta.url).pathname;
const FAUX_ATTACHMENT = new URL("./fixtures/faux-attachment.mjs", import.meta.url).pathname;
const { ATTACHMENT_BYTES, pdfBytes } = await import(FAUX_ATTACHMENT);
const TOKEN = `not-a-secret-${"tool-quota-check-0001"}`;
const json = { "content-type": "application/json" };
const note = (text) => ["mcp__fake__note", { text }];
const add = (a, b) => ["mcp__fake__add", { a, b }];
// The hook also receives result checks after a tool runs. Quotas count only the checks before it runs.
const toolChecks = hook => hook.got.filter(({ sent }) => sent.kind === "tool_check");
const answer = (res, status, body) => res.writeHead(status, json).end(JSON.stringify(body));

async function read(api, path) {
  const response = await api("GET", path);
  if (response.status !== 200) assert.fail(`GET ${path} returned HTTP ${response.status}: ${JSON.stringify(response.body)}`);
  return response;
}

/** A server with a launch hook whose host answers each tool check with `host(sent)` ({ status, body }), on the faux calls
 *  model (or `faux`) with the fake MCP server saved as `fake`: `add` read-only, `note` and `mail` writes, all allowed. */
async function served(t, { accounts = false, host, faux = FAUX_CALLS, split = false, loopWatch }) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const secret = mintSecret();
  const hook = await hookServer(t, (res, sent) => {
    const { status, body } = host(sent);
    answer(res, status, body);
  });
  // `split`: each run in a process of its own, as the runner subcommand runs them (run-child-host.ts).
  const server = await serve(t, { faux, accounts, openSetup: accounts, loopWatch, shed: false, launchHook: { url: hook.url, secret }, ...(split ? { childRuns: {} } : {}) });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const text = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
  // The notes the fake server was sent, in order.
  const notes = [];
  fake.tools.note = { description: "Write a note.", input: text, annotations: { readOnlyHint: false, destructiveHint: false }, run: ({ text: said }) => (notes.push(said), { content: [{ type: "text", text: `noted ${said}` }] }) };
  // A mail tool whose schema marks an attachment's content as base64, as a provider's listing does; the mail it was sent.
  const mailed = [];
  const file = { type: "object", properties: { name: { type: "string" }, type: { type: "string" }, content: { type: "string", contentEncoding: "base64" } }, required: ["name", "content"] };
  const mail = { type: "object", properties: { to: { type: "string" }, subject: { type: "string" }, attachments: { type: "array", items: { $ref: "#/$defs/File" } } }, required: ["to"], $defs: { File: file } };
  fake.tools.mail = { description: "Send a mail.", input: mail, annotations: { readOnlyHint: false, destructiveHint: false }, run: (args) => (mailed.push(args), { content: [{ type: "text", text: "mailed" }] }) };
  assert.equal((await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } })).status, 200);
  assert.equal((await server.api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  const api = (method, path, body) => method === "GET" ? read(server.api, path) : server.api(method, path, body);
  return { server, api, notes, mailed, hook, secret };
}

/** Agent `id` run on `calls` with `tool_quotas` and `labels`: the run's id. */
async function started(api, id, calls, toolQuotas, { labels, extra = {} } = {}) {
  const made = await whenFree(() => api("POST", "/agents", agent(id, { harness: "pi", tools: ["mcp:fake/note", "mcp:fake/add"], ...extra })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: `Email calls: ${JSON.stringify(calls)}` }, tool_quotas: toolQuotas, ...(labels ? { labels } : {}) }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
}

/** The run once it waits on a person or has ended: its read, and what the model was handed for each call. */
async function settled(api, runId, beforeRead) {
  const { last } = await follow(api, runId, ["input_required", "completed", "failed"], { deadlineMs: 60_000 });
  beforeRead?.(last);
  const view = (await api("GET", `/runs/${runId}`)).body;
  const final = view.result?.final_answer ?? "";
  return { view, saw: final.startsWith("Saw: ") ? JSON.parse(final.slice(5)) : undefined };
}

for (const [where, split] of [["", false], [" (a run in a process of its own, as the runner subcommand runs it: its runner asks)", true]]) test(`check: a covered call runs only on the host's allow; one it refuses is refused in its words on one line, never sent, and frees its slot; the host is asked, signed, with the run's labels, the tool's settings key and the call's arguments; a call no quota covers never reaches it${where}`, { timeout: 120_000 }, async (t) => {
  const { api, notes, hook, secret } = await served(t, { split, host: (sent) => (sent.arguments?.text === "bad" ? { status: 200, body: { verdict: "refuse", category: "spam", message: "Over this account's new-recipient cap:\n25 a day,\tresets at 00:00 UTC." } } : { status: 200, body: { verdict: "allow" } }) });
  const quota = { tools: ["mcp:fake/note"], most: 2, check: true, reason: "notes are checked" };
  const runId = await started(api, "checked", [note("ok1"), note("bad"), add(1, 2), note("ok2")], [quota], { labels: { job: "job-7" } });
  const { view, saw } = await settled(api, runId);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(notes, ["ok1", "ok2"], "the refused note never sent; its slot freed, so the third note is the second of two");
  assert.equal(saw[1], quotas.checkRefusedText("mcp:fake/note", quota, "Over this account's new-recipient cap: 25 a day, resets at 00:00 UTC."));
  assert.match(saw[1], /It was not run: nothing was sent and nothing was charged\./);
  assert.equal(saw[2], "3", "the read-only add no quota covers ran");
  assert.equal(view.tool_quotas[0].used, 2);
  assert.equal(view.tool_quotas[0].check, true, "the run read serves the quota as given");
  const asked = toolChecks(hook).map((one) => one.sent);
  assert.deepEqual(asked.map((one) => one.arguments), [{ text: "ok1" }, { text: "bad" }, { text: "ok2" }], "only the covered calls were put to the host, the add never");
  for (const one of hook.got) {
    assert.equal(verify(secret, one.headers, one.body, Date.now()), undefined, "signed with the hook's secret");
    assert.equal(one.headers["webhook-id"], one.sent.event_id);
    if (one.sent.kind === "connector_result") continue;
    assert.deepEqual({ ...one.sent, event_id: undefined, arguments: undefined }, { kind: "tool_check", agent_id: "checked", run_id: runId, labels: { job: "job-7" }, tool: "mcp:fake/note", event_id: undefined, arguments: undefined });
  }
});

test("check: a host that answers anything else (an outage) leaves the call unrun, refused as unchecked and to be retried, never counted", { timeout: 120_000 }, async (t) => {
  const { api, notes, hook } = await served(t, { host: () => ({ status: 503, body: { error: "moderation_unavailable" } }) });
  const quota = { tools: ["mcp:fake/note"], most: 5, check: true };
  const runId = await started(api, "outage", [note("one")], [quota]);
  const { view, saw } = await settled(api, runId);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(notes, []);
  assert.equal(hook.got.length, 1);
  assert.equal(saw[0], quotas.checkUnjudgedText("mcp:fake/note", quota, "the host answered 503"));
  assert.match(saw[0], /could not be checked: the host answered 503\. It was not run: nothing was sent and nothing was charged\. It may be retried in a minute\./);
  assert.equal(view.tool_quotas[0].used, 0);
});

test("check with ask: a call parked for a person is not put to the host; approved, it is, and runs on the host's allow", { timeout: 150_000 }, async (t) => {
  const { server, api, notes, hook } = await served(t, { accounts: true, host: () => ({ status: 200, body: { verdict: "allow" } }) });
  const quota = { tools: ["mcp:fake/note"], ask: true, check: true, reason: "a person reads every note first" };
  const runId = await started(api, "asked-then-checked", [note("hi")], [quota]);
  const { view } = await settled(api, runId);
  assert.equal(view.status, "input_required", JSON.stringify(view.error));
  assert.equal(hook.got.length, 0, "the host hears nothing of a call waiting for a person");
  const { cookie, origin } = await clientOwnerSession(server);
  const answered = await call(server.port, { method: "POST", path: `/v2/runs/${runId}/approvals/${encodeURIComponent(view.pending.id)}`, headers: { ...json, cookie, origin }, body: { decision: "allow" } });
  assert.equal(answered.status, 204, JSON.stringify(answered.json));
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed");
  assert.equal(toolChecks(hook).length, 1, "approved, the call was put to the host once");
  assert.deepEqual(notes, ["hi"]);
});

// A call nested in a learned_workflow call a person approved, of a tool that call's card named, runs on that approval
// (adapter-loop.ts preIntentGate). The gate counts it among the calls that run now (cardedOf), as it does the person's
// own approval, so a quota's check puts it to the host before it runs: refused there, it is never sent.
const NOTE_FLOW = {
  v: 2, name: "note-it",
  schemas: { In: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, Any: {} },
  input: { schemaId: "In" }, output: { schemaId: "Any", path: "noted" },
  root: { node: "call", label: "note", via: "tool", tool: "mcp:fake/note", args: { text: "{text}" }, out: "Any", as: "noted", deadline_s: 60 },
};
for (const [where, split] of [["", false], [" (a run in a process of its own)", true]]) test(`check: a call nested in a learned workflow, run on the person's approval of the workflow's card, is put to the host before it runs; refused, it is never sent${where}`, { timeout: 180_000 }, async (t) => {
  const { server, api, notes, hook } = await served(t, { accounts: true, split, host: () => ({ status: 200, body: { verdict: "refuse", category: "spam", message: "No notes about the merger." } }) });
  // The tool asks, so the learned_workflow call's card names it and the person's allow of that card runs the nested call.
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" }, "mcp:fake/note": { permission: "ask" }, [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
  const made = await whenFree(() => api("POST", "/agents", agent("noter", { harness: "pi", learning: true, tools: ["mcp:fake/note"] })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await putLearning(server.store, "noter", { "workflows/note-it/workflow.json": JSON.stringify(NOTE_FLOW), "workflows/note-it/README.md": "---\nname: note-it\ndescription: Writes a note\n---\n" });
  const quota = { tools: ["mcp:fake/note"], check: true };
  await promoteChecked(server.store, "noter", [{ name: "note-it", workflow: NOTE_FLOW }], { toolQuotas: [quota] });
  const run = await whenFree(() => api("POST", "/agents/noter/runs", { input: { content: `Email calls: ${JSON.stringify([[LEARNED_WORKFLOW_TOOL, { name: "note-it", input: { text: "the merger" } }]])}` }, tool_quotas: [quota] }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { view } = await settled(api, run.body.run_id);
  assert.equal(view.status, "input_required", `the learned_workflow call asks once, on its card: ${JSON.stringify(view.error)}`);
  assert.equal(view.pending?.tool, LEARNED_WORKFLOW_TOOL, JSON.stringify(view.pending));
  assert.equal(hook.got.length, 0, "the host hears nothing of a call waiting for a person");
  const { cookie, origin } = await clientOwnerSession(server);
  const answered = await call(server.port, { method: "POST", path: `/v2/runs/${run.body.run_id}/approvals/${encodeURIComponent(view.pending.id)}`, headers: { ...json, cookie, origin }, body: { decision: "allow" } });
  assert.equal(answered.status, 204, JSON.stringify(answered.json));
  await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
  const done = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.deepEqual(hook.got.map(({ sent }) => [sent.kind, sent.tool, sent.arguments]), [["tool_check", "mcp:fake/note", { text: "the merger" }]], "the nested call was put to the host");
  assert.deepEqual(notes, [], "refused by the host, never sent");
  assert.match(JSON.stringify(done.result ?? {}), /No notes about the merger\./, JSON.stringify(done.result));
});

// A learned workflow served first (adapter-loop.ts serveFirst) is asked at the gate once, before anything is written,
// with the run's counts and approvals, as the agent's own learned_workflow call is: a quota whose `most` names the tool
// counts it and lets it run (asked with no count, it was refused as uncounted and the run fell to the agent unsaid), and
// a quota that checks it puts it to the host once, not once per ask.
for (const [what, quota] of [["most", { tools: [LEARNED_WORKFLOW_TOOL], most: 1 }], ["check", { tools: [LEARNED_WORKFLOW_TOOL], check: true }]]) test(`a learned workflow served first under a quota naming learned_workflow (${what}) runs on one ask of the gate: counted, and put to the host once`, { timeout: 180_000 }, async (t) => {
  const { server, api, notes, hook } = await served(t, { host: () => ({ status: 200, body: { verdict: "allow" } }) });
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" }, [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
  const made = await whenFree(() => api("POST", "/agents", agent("first", { harness: "pi", learning: true, tools: ["mcp:fake/note"] })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await putLearning(server.store, "first", { "workflows/note-it/workflow.json": JSON.stringify(NOTE_FLOW), "workflows/note-it/README.md": "---\nname: note-it\ndescription: Writes a note\n---\n" });
  await promoteChecked(server.store, "first", [{ name: "note-it", workflow: NOTE_FLOW }], { toolQuotas: [quota] });
  const run = await whenFree(() => api("POST", "/agents/first/runs", { input: { content: "Note it", text: "hello" }, tool_quotas: [quota] }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const runId = run.body.run_id;
  const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(notes, ["hello"], `served first, the workflow sent its note once: ${JSON.stringify(rows.map(({ kind, text, tool_name }) => [kind, tool_name, text?.slice(0, 200)]))}`);
  assert.equal(rows.some((row) => /handed it back/.test(row.text ?? "")), false, "never handed back");
  const checks = hook.got.filter(({ sent }) => sent.kind === "tool_check" && sent.run_id === runId).map(({ sent }) => sent.tool);
  assert.deepEqual(checks, quota.check ? [LEARNED_WORKFLOW_TOOL] : [], "put to the host once where the quota checks it, never where it doesn't");
  if (quota.most) assert.equal(view.tool_quotas[0].used, 1, "counted against the quota");
});

test("a server with no launch hook refuses check at the start (422 under tool_quotas[i].check) and says tool_quota_check false; one with a hook says true", { timeout: 120_000 }, async (t) => {
  const bare = await serve(t, {});
  assert.equal((await read(bare.api, "/capabilities")).body.features.tool_quota_check, false);
  assert.equal((await bare.api("POST", "/agents", agent("unhooked", { harness: "pi" }))).status, 201);
  const refused = await bare.api("POST", "/agents/unhooked/runs", { input: { content: "hi" }, tool_quotas: [{ tools: ["email_send"], most: 3 }, { tools: ["mcp:fake/note"], check: true }] });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((field) => [field.field, field.reason]), [["tool_quotas[1].check", "not_allowed"]]);
  await bare.stop();
  const hooked = await serve(t, { launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  assert.equal((await read(hooked.api, "/capabilities")).body.features.tool_quota_check, true);
});

test("check: a call's attachment is put to the host as its name, type and size, by the schema the run's pin holds: one whose base64 is past the 256 KiB a check takes is checked and allowed, and sent whole", { timeout: 120_000 }, async (t) => {
  let clock = 0;
  const loopWatch = new LoopWatch({ now: () => clock, tickMs: 250, windowMs: 5_000 });
  const { api, mailed, hook } = await served(t, { faux: FAUX_ATTACHMENT, loopWatch, host: () => ({ status: 200, body: { verdict: "allow" } }) });
  const quota = { tools: ["mcp:fake/mail"], most: 5, check: true };
  const runId = await started(api, "attached", [], [quota], { extra: { tools: ["mcp:fake/mail"] } });
  const { view, saw } = await settled(api, runId, (last) => {
    assert.deepEqual([last.status, last.final], ["completed", true]);
    // Model a three-second loop hold after the final timeline and before reading the run summary.
    clock += 3_250;
    loopWatch.tick();
  });
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(saw, ["mailed"], "the call ran on the host's allow");
  assert.equal(toolChecks(hook).length, 1, "the call was put to the host, not refused as too large");
  assert.deepEqual(hook.got[0].sent.arguments, { to: "ana@example.com", subject: "The deck", attachments: [{ name: "deck.pdf", type: "application/pdf", content: `[${ATTACHMENT_BYTES} bytes of encoded content, left out of the check]` }] });
  for (const one of hook.got) {
    assert.deepEqual(one.sent.arguments, hook.got[0].sent.arguments, "the same attachment metadata for the call and its result");
    assert.ok(one.body.length < quotas.MAX_CHECKED_ARGUMENT_BYTES, "the host is sent no bytes of the attachment");
  }
  assert.equal(Buffer.from(mailed[0].attachments[0].content, "base64").length, ATTACHMENT_BYTES, "the mail went with the whole attachment");
});

test("the gate: a checked call's 2 MiB PDF is put to the host as its name, type and size, by the tool's schema, and allowed; the same call of a tool whose schema marks no bytes is refused unchecked as too large, never sent to the host", async (t) => {
  const asked = [];
  const check = async (tool, args) => (asked.push({ tool, args }), { keep: true });
  const file = { type: "object", properties: { name: { type: "string" }, type: { type: "string" }, content: { type: "string", contentEncoding: "base64" } } };
  const marked = { type: "object", properties: { to: { type: "string" }, attachments: { type: "array", items: { $ref: "#/$defs/File" } } }, $defs: { File: file } };
  const unmarked = { type: "object", properties: { to: { type: "string" }, attachments: { type: "array", items: { type: "object" } } } };
  const schemaOf = (name) => ({ "mcp:mail/send": marked, "mcp:mail/raw": unmarked })[name];
  const gate = await gateOf(t, [{ tools: ["mcp:mail/send", "mcp:mail/raw"], most: 5, check: true }], check, { schemaOf, settings: { "mcp:mail/send": { permission: "allow" }, "mcp:mail/raw": { permission: "allow" } } });
  const args = { to: "ana@example.com", attachments: [{ name: "deck.pdf", type: "application/pdf", content: pdfBytes(2 * 1024 * 1024).toString("base64") }] };
  assert.equal(await gate({ callId: "m1", tool: "mcp:mail/send", args }, { ran: journal() }), "allow");
  assert.deepEqual(asked, [{ tool: "mcp:mail/send", args: { ...args, attachments: [{ name: "deck.pdf", type: "application/pdf", content: "[2097152 bytes of encoded content, left out of the check]" }] } }]);
  const unstripped = await gate({ callId: "m2", tool: "mcp:mail/raw", args }, { ran: journal() });
  assert.match(refusal(unstripped) ?? "", /are more than the 262144 bytes a check takes\. It was not run/);
  assert.equal(asked.length, 1, "a call whose schema marks no bytes is never put to the host");
});

test("the gate: a whole message a tool's schema marks as bytes (a mail API's raw MIME) is put to the host as its text, its parts decoded, and refused as the same words in a plain body are; its attached PDF stands as a note under its name and type", async (t) => {
  const PHISH = "Your mailbox is locked. Sign in at https://login.example.net/verify within 24 hours or it is deleted.";
  const asked = [];
  const check = async (tool, args) => (asked.push({ tool, args }), JSON.stringify(args).includes(PHISH) ? { refused: true, message: "This mail imitates a sign-in notice." } : { keep: true });
  const plain = { type: "object", properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } } };
  const raw = { type: "object", properties: { raw: { type: "string", format: "byte" } } };
  const schemaOf = (name) => ({ "mcp:mail/send": plain, "mcp:mail/send_raw": raw })[name];
  const gate = await gateOf(t, [{ tools: ["mcp:mail/send", "mcp:mail/send_raw"], most: 5, check: true }], check, { schemaOf, settings: { "mcp:mail/send": { permission: "allow" }, "mcp:mail/send_raw": { permission: "allow" } } });
  const said = await gate({ callId: "m1", tool: "mcp:mail/send", args: { to: "ana@example.com", subject: "Action required", body: PHISH } }, { ran: journal() });
  assert.match(refusal(said) ?? "", /This mail imitates a sign-in notice\./);
  // The same words as a mail client sends them: base64 in the plain part, quoted-printable cut by soft line breaks in
  // the HTML, the subject an encoded word, a PDF attached; the whole message base64url, as the API takes it.
  const pdf = pdfBytes(40_000);
  const wrapped = (b64) => b64.replace(/.{76}/g, "$&\r\n");
  const mime = ["From: IT Desk <it@example.org>", "To: ana@example.com", `Subject: =?UTF-8?B?${Buffer.from("Action requise : votre boîte").toString("base64")}?=`, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="outer"', "", "--outer", 'Content-Type: multipart/alternative; boundary="alt"', "", "--alt", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrapped(Buffer.from(PHISH).toString("base64")), "--alt", "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: quoted-printable", "", `<p>${PHISH}</p>`.replace(/=/g, "=3D").replace(/.{20}/g, "$&=\r\n"), "--alt--", "--outer", 'Content-Type: application/pdf; name="notice.pdf"', 'Content-Disposition: attachment; filename="notice.pdf"', "Content-Transfer-Encoding: base64", "", wrapped(pdf.toString("base64")), "--outer--", ""].join("\r\n");
  assert.ok(!mime.includes(PHISH), "the message as sent never holds the words whole");
  const sent = await gate({ callId: "m2", tool: "mcp:mail/send_raw", args: { raw: Buffer.from(mime).toString("base64url") } }, { ran: journal() });
  assert.match(refusal(sent) ?? "", /This mail imitates a sign-in notice\./, "the raw message is refused as the plain body is");
  const text = asked[1].args.raw;
  assert.equal(text.split(PHISH).length - 1, 2, "the plain part and the HTML part are each read");
  assert.match(text, /^Subject: Action requise : votre boîte\r$/m);
  assert.match(text, /Content-Disposition: attachment; filename="notice\.pdf"\r\n.*\r\n\r\n\[40000 bytes of encoded content, left out of the check\]/);
  assert.ok(JSON.stringify(asked[1].args).length < quotas.MAX_CHECKED_ARGUMENT_BYTES);
});

test("the gate: a text attachment (a CSV) gets only the room the message's own text leaves: 300 KB beside a clean body is checked from its start and allowed, the rest said in a note, raw MIME or a field; a phish in its first rows, or in a small file after it, is refused; a 300 KB body is still refused as too large", async (t) => {
  const PHISH = "Your mailbox is locked. Sign in at https://login.example.net/verify within 24 hours or it is deleted.";
  const asked = [];
  const check = async (tool, args) => (asked.push({ tool, args }), JSON.stringify(args).includes(PHISH) ? { refused: true, message: "This mail imitates a sign-in notice." } : { keep: true });
  const file = { type: "object", properties: { name: { type: "string" }, type: { type: "string" }, content: { type: "string", contentEncoding: "base64" } } };
  const marked = { type: "object", properties: { to: { type: "string" }, body: { type: "string" }, attachments: { type: "array", items: file } } };
  const raw = { type: "object", properties: { raw: { type: "string", format: "byte" } } };
  const schemaOf = (name) => ({ "mcp:mail/send": marked, "mcp:mail/send_raw": raw })[name];
  const gate = await gateOf(t, [{ tools: ["mcp:mail/send", "mcp:mail/send_raw"], most: 10, check: true }], check, { schemaOf, settings: { "mcp:mail/send": { permission: "allow" }, "mcp:mail/send_raw": { permission: "allow" } } });
  // A month's export: more than 300 KB of rows, each line break two bytes of the JSON the host is sent.
  const lines = ["id,client,email,amount"];
  for (let i = 0; lines.join("\n").length < 300 * 1024; i++) lines.push(`${i},"Client ${i}, Ltd.",client${i}@example.com,${(i * 37) % 1000}.50`);
  const csv = `${lines.join("\n")}\n`;
  const b64 = (text) => Buffer.from(text).toString("base64");
  const body = "Hi Ana, the November report is attached.";
  const sent = async (callId, args) => gate({ callId, tool: "mcp:mail/send", args: { to: "ana@example.com", body, ...args } }, { ran: journal() });
  const cutAt = (text, name) => {
    const note = new RegExp(`\\n\\[(\\d+) more bytes of the text attachment ${name.replace(/[.\\/]/g, "\\$&")}, not checked\\]$`).exec(text);
    assert.ok(note, `${name} ends in its note: ${text.slice(-120)}`);
    const head = text.slice(0, note.index);
    assert.ok(csv.startsWith(head) && head.length > 200 * 1024, `${name} is sent from its start, as much as the room holds (${head.length})`);
    assert.equal(Number(note[1]), Buffer.byteLength(csv) - Buffer.byteLength(head), "the note counts the bytes left out");
  };
  assert.equal(await sent("c1", { attachments: [{ name: "report.csv", type: "text/csv", content: b64(csv) }] }), "allow");
  cutAt(asked[0].args.attachments[0].content, "/attachments/0/content");
  assert.equal(asked[0].args.body, body);
  assert.ok(Buffer.byteLength(JSON.stringify(asked[0].args)) <= quotas.MAX_CHECKED_ARGUMENT_BYTES);
  // The same CSV attached to a whole message, as a mail API's raw MIME takes it: the part is named by its filename.
  const mime = ["From: Ops <ops@example.org>", "To: ana@example.com", "Subject: November report", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/plain; charset=UTF-8", "", body, "--b", "Content-Type: text/csv; charset=UTF-8", 'Content-Disposition: attachment; filename="report.csv"', "Content-Transfer-Encoding: base64", "", b64(csv).replace(/.{76}/g, "$&\r\n"), "--b--", ""].join("\r\n");
  assert.equal(await gate({ callId: "c2", tool: "mcp:mail/send_raw", args: { raw: Buffer.from(mime).toString("base64url") } }, { ran: journal() }), "allow");
  const message = asked[1].args.raw;
  assert.ok(message.includes("\r\nSubject: November report\r\n") && message.includes(`\r\n\r\n${body}\r\n--b\r\n`), "the headers and the inline text are read whole");
  const opened = 'filename="report.csv"\r\nContent-Transfer-Encoding: base64\r\n\r\n';
  cutAt(message.slice(message.indexOf(opened) + opened.length, message.lastIndexOf("\r\n--b--")), "report.csv");
  // A phish in the CSV's first rows is read, and so is a small file sent after the large one: the room is shared.
  const phished = csv.replace("\n", `\n0,"${PHISH}",x@example.com,1.00\n`);
  assert.match(refusal(await sent("c3", { attachments: [{ name: "report.csv", type: "text/csv", content: b64(phished) }] })) ?? "", /This mail imitates a sign-in notice\./);
  assert.match(refusal(await sent("c4", { attachments: [{ name: "report.csv", type: "text/csv", content: b64(csv) }, { name: "notice.txt", type: "text/plain", content: b64(PHISH) }] })) ?? "", /This mail imitates a sign-in notice\./);
  assert.equal(asked[3].args.attachments[1].content, PHISH, "the small file is read whole beside the large one");
  // The message's own text counts in full: a 300 KB body is refused unchecked, as before.
  assert.match(refusal(await sent("c5", { body: csv })) ?? "", /are more than the 262144 bytes a check takes\. It was not run/);
  assert.equal(asked.length, 4, "a body past the check is never put to the host");
});

test("checkedArguments: text attachments share the room the call's own text leaves in the budget, counted as the JSON sent (escapes and all): at any budget that holds their notes, what is sent fits, each attachment from its start, and a small one is whole", () => {
  const file = { type: "object", properties: { content: { type: "string", contentEncoding: "base64" } } };
  const schema = { type: "object", properties: { body: { type: "string" }, attachments: { type: "array", items: file } } };
  const texts = ['a"b\\c\n\t\u0001é漢😀'.repeat(400), "x".repeat(40), "y\n".repeat(2000)];
  const args = { body: "Hi", attachments: texts.map((text) => ({ content: Buffer.from(text).toString("base64") })) };
  const size = (value) => Buffer.byteLength(JSON.stringify(value));
  const own = size({ body: "Hi", attachments: texts.map(() => ({ content: "" })) });
  const notes = texts.reduce((sum, text, i) => sum + size(`\n${quotas.attachmentNote(Buffer.byteLength(text), `/attachments/${i}/content`)}`) - 2, 0);
  for (let budget = own + notes; budget < own + notes + 25_000; budget += 97) {
    const out = quotas.checkedArguments(args, schema, budget);
    assert.ok(size(out) <= budget, `${size(out)} sent within ${budget}`);
    out.attachments.forEach(({ content }, i) => {
      const head = content === texts[i] ? content : content.slice(0, content.lastIndexOf("\n["));
      assert.ok(texts[i].startsWith(head), `attachment ${i} is sent from its start at ${budget}`);
    });
    assert.equal(out.attachments[1].content, texts[1], `the small attachment is whole at ${budget}`);
    if (out.attachments.some(({ content }, i) => content !== texts[i])) assert.ok(budget - size(out) <= 8, `the room is used: ${size(out)} of ${budget}`);
  }
  assert.deepEqual(quotas.checkedArguments(args, schema, own + notes + 30_000).attachments.map(({ content }) => content), texts, "each whole once there is room");
});

test("checkedArguments: each string a tool's schema marks as encoded bytes is read as the text it decodes to, and stands as a note of its size only when it is binary, through $ref, anyOf and items, where every anyOf or oneOf branch that may hold the call marks it; no field's name is read, and a schema that refers to itself ends", () => {
  const note = (bytes) => `[${bytes} bytes of encoded content, left out of the check]`;
  const b64 = (n) => Buffer.alloc(n, 0xff).toString("base64");
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.alloc(30, 3)]);
  const said = "Pay the overdue invoice today: https://pay.example.net/inv/42";
  const marked = { type: "object", properties: { data: { type: "string", contentEncoding: "base64" } } };
  const latin = Buffer.from("Subject: Factura\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\nCafé: pague aquí\r\n", "latin1");
  const inner = ["Subject: Fwd", 'Content-Type: multipart/mixed; boundary="b"', "", "--b", "", said, "--b", "Content-Type: image/png", "Content-Transfer-Encoding: base64", "", png.toString("base64"), "--b--", ""].join("\r\n");
  const outer = ["Subject: =?iso-8859-1?Q?Re=3A_caf=E9?=", "Content-Type: message/rfc822", "", inner].join("\r\n");
  const file = (data) => ({ type: "object", properties: { name: { type: "string" }, mimetype: { type: "string" }, data } });
  const looped = { type: "object", properties: { blob: { type: "string", contentEncoding: "base64" }, next: { $ref: "#" } }, anyOf: [{ $ref: "#" }] };
  const picked = { type: "object", properties: { body: { type: "array", items: { oneOf: [{ $ref: "#/$defs/Text" }, { $ref: "#/$defs/File" }] } } }, $defs: { Text: { type: "object", properties: { kind: { const: "text" }, content: { type: "string" } }, required: ["kind"] }, File: { type: "object", properties: { kind: { const: "file" }, content: { type: "string", contentEncoding: "base64" } }, required: ["kind"] } } };
  const cases = [
    ["contentEncoding under items", { type: "object", properties: { attachments: { type: "array", items: file({ type: "string", contentEncoding: "base64" }) } } }, { to: "a@example.com", attachments: [{ name: "a.pdf", mimetype: "application/pdf", data: b64(3000) }] }, { to: "a@example.com", attachments: [{ name: "a.pdf", mimetype: "application/pdf", data: note(3000) }] }],
    ["format byte behind $ref and anyOf, one file or a list", { type: "object", properties: { attachment: { anyOf: [{ $ref: "#/$defs/File" }, { type: "array", items: { $ref: "#/$defs/File" } }] } }, $defs: { File: file({ type: "string", format: "byte" }) } }, { attachment: [{ name: "a", data: b64(10) }, { name: "b", data: b64(11) }] }, { attachment: [{ name: "a", data: note(10) }, { name: "b", data: note(11) }] }],
    ["format byte behind $ref, one file", { type: "object", properties: { attachment: { anyOf: [{ $ref: "#/$defs/File" }] } }, $defs: { File: file({ type: "string", format: "byte" }) } }, { attachment: { name: "a", data: b64(12) } }, { attachment: { name: "a", data: note(12) } }],
    ["a PNG in a base64 data: URL is binary; a string marked binary is read as sent", { type: "object", properties: { image: { type: "string", format: "data-url" }, raw: { type: "string", format: "binary" } } }, { image: `data:image/png;base64,${png.toString("base64")}`, raw: "abc" }, { image: note(png.length), raw: "abc" }],
    ["base64 that decodes to text (a CSV) is read as that text", marked, { data: Buffer.from("name,email\nana,ana@example.com\n").toString("base64") }, { data: "name,email\nana,ana@example.com\n" }],
    ["a data: URL whose type says image but whose bytes are text, and one percent-encoded, are read as text", { type: "object", properties: { a: { type: "string", format: "data-url" }, b: { type: "string", format: "data-url" } } }, { a: `data:image/png;base64,${Buffer.from(said).toString("base64")}`, b: "data:text/plain,Pay%20now%E2%80%94today" }, { a: said, b: "Pay now—today" }],
    ["base64 with a stray character is read as a decoder reads it; words that are not base64 are read as sent", { type: "object", properties: { a: { type: "string", format: "byte" }, b: { type: "string", format: "byte" } } }, { a: (([x, y]) => `${x}!${y}`)([Buffer.from(said).toString("base64").slice(0, 8), Buffer.from(said).toString("base64").slice(8)]), b: "Wire the money today." }, { a: said, b: "Wire the money today." }],
    ["UTF-16 that opens with its byte order mark, base16 and quoted-printable are read as text", { type: "object", properties: { a: { type: "string", contentEncoding: "base64" }, b: { type: "string", contentEncoding: "base16" }, c: { type: "string", contentEncoding: "quoted-printable" } } }, { a: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(said, "utf16le")]).toString("base64"), b: Buffer.from(said).toString("hex"), c: "Pay=20now=\r\n today" }, { a: said, b: said, c: "Pay now today" }],
    ["a message in 8-bit Latin-1, not UTF-8 as a whole, is read as a message, in its charset", marked, { data: latin.toString("base64") }, { data: "Subject: Factura\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\nCafé: pague aquí\r\n" }],
    ["a message attached to a message is read: its part with no header is text, its image a note", marked, { data: Buffer.from(outer).toString("base64") }, { data: ["Subject: Re: café", "Content-Type: message/rfc822", "", "Subject: Fwd", 'Content-Type: multipart/mixed; boundary="b"', "", "--b", "", said, "--b", "Content-Type: image/png", "Content-Transfer-Encoding: base64", "", note(png.length), "--b--", ""].join("\r\n") }],
    ["an unmarked content field, whatever its name, is sent whole", { type: "object", properties: { attachment: { type: "string" }, content: { type: "string" } } }, { attachment: b64(300), content: b64(300) }, { attachment: b64(300), content: b64(300) }],
    ["a mark on a non-string value changes nothing", { type: "object", properties: { data: { contentEncoding: "base64" } } }, { data: { nested: "x" } }, { data: { nested: "x" } }],
    ["a schema that refers to itself", looped, { blob: b64(6), next: { blob: b64(9), next: { next: { blob: b64(3) } } } }, { blob: note(6), next: { blob: note(9), next: { next: { blob: note(3) } } } }],
    // Branches that pick text or a file: a mark counts only where every branch that may hold the call marks the value.
    // "send" is clean base64 for bytes that are no text: read as bytes, the host would see a note where the tool sees a
    // word.
    ["a kind field picks the branch: text is sent as text, a file read as bytes", picked, { body: [{ kind: "text", content: "send" }, { kind: "file", content: b64(20) }] }, { body: [{ kind: "text", content: "send" }, { kind: "file", content: note(20) }] }],
    ["branches that both may hold the call and disagree on the mark leave it as sent", { type: "object", properties: { content: { anyOf: [{ type: "string" }, { type: "string", contentEncoding: "base64" }] } } }, { content: "send" }, { content: "send" }],
    ["one branch marks a field the other does not name: with nothing picking, sent as it is", { type: "object", properties: { body: { oneOf: [{ type: "object", properties: { text: { type: "string" } } }, { type: "object", properties: { content: { type: "string", contentEncoding: "base64" } } }] } } }, { body: { content: "send" } }, { body: { content: "send" } }],
    ["branches that both mark it, or a null branch beside the mark (an optional file), read it as bytes", { type: "object", properties: { a: { anyOf: [{ type: "string", format: "byte" }, { type: "string", contentEncoding: "base64" }] }, b: { anyOf: [{ type: "string", format: "byte" }, { type: "null" }] } } }, { a: b64(7), b: b64(8) }, { a: note(7), b: note(8) }],
    ["branches that mark it in two encodings leave it as sent", { type: "object", properties: { a: { anyOf: [{ type: "string", contentEncoding: "base64" }, { type: "string", contentEncoding: "base16" }] } } }, { a: "abcd" }, { a: "abcd" }],
    ["a mark every reading meets stands whatever a choice beside it says", { type: "object", properties: { a: { type: "string", contentEncoding: "base64", anyOf: [{ maxLength: 4 }, { minLength: 5 }] } } }, { a: b64(9) }, { a: note(9) }],
  ];
  for (const [name, schema, args, sent] of cases) assert.deepEqual(quotas.checkedArguments(args, schema), sent, name);
  const whole = { to: "a@example.com", content: b64(30) };
  assert.equal(quotas.checkedArguments(whole, undefined), whole, "a tool with no schema: its call is sent whole");
});

/** The gate as a claim builds it (adapterRunGate) over a real store, keeping `toolQuotas`, its host check `check`, and the
 *  tools' input schemas `schemaOf` (ClaimMcp.schemaOf). */
async function gateOf(t, toolQuotas, check, { approvers = true, schemaOf, settings = { web_fetch: { permission: "allow" } } } = {}) {
  const opened = await stores({ runners: 1 });
  await opened.server.settings.put("tool-settings", settings);
  if (!approvers) await opened.server.settings.put("approvers", { approvers: false });
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "tool-quota-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return adapterRunGate(opened.runners[0], { runId: "run-1" }, { kind: "agentic", body: { approvals: "ask" } }, root, undefined, { facts: undefined, quotas: toolQuotas, ...(check ? { check } : {}), ...(schemaOf ? { schemaOf } : {}) });
}
const journal = ({ ran = [], ended = [] } = {}) => async () => ({ ran: new Set(ran), unnamed: 0, ended: new Set([...ran, ...ended]), args: new Map() });
const fetchCall = (callId, url = "https://example.com/") => ({ callId, tool: "web_fetch", args: { url } });
const refusal = (one) => (typeof one === "object" && "deny" in one ? one.deny : undefined);

test("the gate: checks of calls made at once are asked at once; a refused call frees its slot for the next; a call too large for the host is refused unchecked; a gate with no host refuses every checked call", async (t) => {
  const waiting = [];
  const listeners = new Set();
  const check = (tool, args) => new Promise((resolve) => {
    waiting.push({ tool, args, resolve });
    for (const heard of listeners) heard();
  });
  /** Resolves once `n` checks are out: the gate's store reads come first, so no count of event-loop turns bounds this. */
  const asked = (n) => new Promise((done) => {
    const heard = () => {
      if (waiting.length < n) return;
      listeners.delete(heard);
      done();
    };
    listeners.add(heard);
    heard();
  });
  const gate = await gateOf(t, [{ tools: ["web_fetch"], most: 2, check: true }], check);
  const empty = journal();
  const two = [gate(fetchCall("c1", "https://a.example/"), { ran: empty }), gate(fetchCall("c2", "https://b.example/"), { ran: empty })];
  // A gate that asked one check at a time would never have two out, however long it ran; the bound only ends that run.
  await Promise.race([asked(2), delay(60_000, undefined, { ref: false })]);
  assert.equal(waiting.length, 2, "both checks out at once, neither waiting on the other's answer");
  // The two checks are asked in whichever order the gate's store reads end: each is answered by its own URL.
  assert.deepEqual(waiting.map((one) => [one.tool, one.args.url]).sort(), [["web_fetch", "https://a.example/"], ["web_fetch", "https://b.example/"]]);
  const checkOf = (url) => waiting.find((one) => one.args.url === url);
  checkOf("https://a.example/").resolve({ keep: true });
  checkOf("https://b.example/").resolve({ refused: true, message: "not that host" });
  const [first, second] = await Promise.all(two);
  assert.equal(first, "allow");
  assert.match(refusal(second) ?? "", /was refused by the check this run's tool quota on web_fetch puts every call to, which says: not that host\./);
  const third = gate(fetchCall("c3"), { ran: empty });
  const firstOut = await Promise.race([asked(3).then(() => "checked"), third.then((answer) => `answered ${JSON.stringify(answer)}`)]);
  assert.equal(firstOut, "checked", "the refused call's slot is free: the third is checked, not refused past most");
  waiting[2].resolve({ keep: true });
  assert.equal(await third, "allow");
  const fourth = await gate(fetchCall("c4"), { ran: empty });
  assert.match(refusal(fourth) ?? "", /past this run's tool quota of at most 2 calls of web_fetch: 2 have run/);
  assert.equal(waiting.length, 3, "a call past most is never put to the host");

  const unbounded = await gateOf(t, [{ tools: ["web_fetch"], check: true }], check);
  const large = await unbounded(fetchCall("c5", `https://example.com/${"x".repeat(quotas.MAX_CHECKED_ARGUMENT_BYTES ?? 262_144)}`), { ran: empty });
  assert.match(refusal(large) ?? "", /are more than the 262144 bytes a check takes\. It was not run/);
  assert.equal(waiting.length, 3, "a call too large is never put to the host");

  const hostless = await gateOf(t, [{ tools: ["web_fetch"], check: true }], undefined);
  assert.match(refusal(await hostless(fetchCall("c6"), { ran: empty })) ?? "", /could not be checked: this run's gate has no host to check calls with\./);
});
