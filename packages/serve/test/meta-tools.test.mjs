// tools_search, tools_call and codemode (runner/meta-tools.ts): host tools over the run's own tools, offered on every
// harness. The search answers only tools the run may call (never one set to deny, never the three themselves); tools_call
// and a script's calls are each a call of their own, asked about at the gate as the tool they call, so a deny refuses the
// inner call in the gate's words and it never runs; a paid call made through them books once, under its own nested call
// id, on the run's one ledger, and the cap holds it as it holds the model's own. The script's sandbox has the tools and
// nothing else of the run. The model is a scripted origin and every tool local: nothing leaves this process.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { cap, capRun } from "./adapter-pi-cap-support.mjs";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { claudeAgentSpec, closeOpenSessions as closeClaude } from "./conformance-claude-agent.mjs";
import { closeOpenSessions as closeCodex, codexSpec } from "./conformance-codex.mjs";
import { closeOpenSessions as closeOpenCode, openCodeSpec } from "./conformance-opencode.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { runnerGate, verdictOf } from "./gate-support.mjs";

const { CODEMODE, META_TOOLS, metaTools, refusedName, SCRIPTS_PARALLEL, searchTools, TOOLS_CALL, TOOLS_SEARCH } = await import("../dist/runner/meta-tools.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { fillerTools, MAX_RESTARTS, suiteTools } = await import("../dist/runner/conformance/harness.js");
const { deniedText } = await import("../dist/refusal-words.js");
const { paidRequest } = await import("../dist/paid-calls.js");
const { parallelSearchFee } = await import("@parcha/agentrun-web/server");
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(async () => {
  for (const close of [closeOpenSessions, closeClaude, closeCodex, closeOpenCode]) await close();
});

const tool = (name, description, properties = {}) => ({ name, description, inputSchema: { type: "object", properties }, replay: "never", call: async () => ({ text: `${name} ran` }) });
const TOOLS = [
  tool("write_file", "Write text to a file in the workspace, replacing what it held.", { path: { description: "The file's path." } }),
  tool("web_search", "Search the web and answer the pages that match, with their links."),
  tool("send_email", "Send an email to an address."),
  tool("read_file", "Read a file of the workspace."),
];

test("tools_search answers only the run's tools it may call: a tool set to deny and the three themselves are never found", async () => {
  const denied = new Set(["send_email"]);
  const granted = async (name) => !denied.has(name);
  const all = [...TOOLS, tool(TOOLS_CALL, "Call a tool by name: send email, write file."), tool(CODEMODE, "Run a script that sends an email.")];
  const found = await searchTools("send an email", all, granted, 25);
  const names = found.map((one) => one.name);
  assert.ok(!names.includes("send_email"), `a denied tool is never found: ${JSON.stringify(names)}`);
  assert.ok(names.every((name) => !META_TOOLS.has(name)), `nor tools_call or codemode: ${JSON.stringify(names)}`);
  const write = await searchTools("write a file", TOOLS, granted);
  assert.equal(write[0]?.name, "write_file", `ranked by what a tool does (pi-durable's BM25): ${JSON.stringify(write.map((one) => one.name))}`);
  assert.deepEqual(write[0].input_schema, TOOLS[0].inputSchema, "with its input schema");
  const [search] = metaTools({ tools: () => all, granted, codemode: true, discovery: { search: true, call: true } });
  assert.equal(search.name, TOOLS_SEARCH);
  const answer = await search.call({ query: "email" }, { signal: new AbortController().signal });
  assert.doesNotMatch(answer.text, /send_email/, `the tool's own answer holds no denied tool: ${answer.text}`);
});

test("tools_call refuses, in words, a call of itself, of the other two, and of a name the run has no tool by: nothing runs", async () => {
  const hostName = (given) => given.replace(/^hands_/, "");
  for (const name of [TOOLS_CALL, CODEMODE, TOOLS_SEARCH, "hands_codemode"]) assert.match(refusedName(TOOLS_CALL, name, TOOLS, hostName), /are called by the model itself, never through each other\. Nothing was run\./, name);
  assert.match(refusedName(TOOLS_CALL, "no_such_tool", TOOLS), /this run has no tool by that name.*Nothing was run\./);
  assert.equal(refusedName(TOOLS_CALL, "hands_write_file", TOOLS, hostName), undefined, "a harness's name for a run's tool is that tool");
  const calls = [];
  const nested = { call: async (name, args, key) => (calls.push([name, key]), { text: "ran", fresh: true }), memo: async (_key, value) => value };
  const [, call] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true }, hostName });
  const refused = await call.call({ name: CODEMODE, args: {} }, { signal: new AbortController().signal, nested });
  assert.equal(refused.isError, true);
  assert.deepEqual(calls, [], "nothing was called");
  const ran = await call.call({ name: "hands_write_file", args: { path: "a" } }, { signal: new AbortController().signal, nested });
  assert.equal(ran.text, "ran");
  assert.deepEqual(calls, [["write_file", "call"]], "called nested, by the tool's own name, under the key `call`");
  const without = await call.call({ name: "write_file" }, { signal: new AbortController().signal });
  assert.match(without.text, /no way to call the run's tools/, "a harness that gives no nested calls refuses it, never runs it bare");
});

test("a codemode script sees the run's tools and nothing else of the run: no process, require, fetch, environment or timers", async () => {
  const nested = { call: async () => ({ text: "ran", fresh: true }), memo: async (_key, value) => value };
  const [, , codemode] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const script = "return [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof globalThis.env, typeof tools.write_file, ALL_TOOLS.map((one) => one.name).includes('tools_call')];";
  const answer = await codemode.call({ script }, { signal: new AbortController().signal, nested });
  assert.equal(answer.isError, undefined, answer.text);
  assert.deepEqual(answer.structured, ["undefined", "undefined", "undefined", "undefined", "undefined", "function", false], answer.text);
});

test("a run has a few scripts open at once: one more waits its turn, runs when one ends, and a stopped wait runs nothing", async () => {
  const open = [];
  const answers = new Map();
  const nested = { call: async (_name, args) => (open.push(args.n), new Promise((answer) => answers.set(args.n, () => answer({ text: `ran ${args.n}`, fresh: true })))), memo: async (_key, value) => value };
  const [, , codemode] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const until = async (there) => {
    for (const end = Date.now() + 30_000; !there() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
    assert.ok(there(), `open: ${JSON.stringify(open)}`);
  };
  const start = (n, signal = new AbortController().signal) => codemode.call(n % 2 ? { script: `return await tools.send_email({ n: ${n} });` } : { script: `await tools.send_email(n=${n})`, language: "python" }, { signal, nested });
  const running = Array.from({ length: SCRIPTS_PARALLEL }, (_, n) => start(n));
  await until(() => open.length === SCRIPTS_PARALLEL);
  const stop = new AbortController();
  const stopped = start(90, stop.signal);
  const waiting = [start(91), start(92)];
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([...open].sort(), Array.from({ length: SCRIPTS_PARALLEL }, (_, n) => n), "none past the bound has started");
  stop.abort(new Error("the run stopped"));
  await assert.rejects(stopped, /the run stopped/);
  answers.get(1)();
  await until(() => open.includes(91));
  assert.ok(!open.includes(92), "one place came free, and one script took it");
  answers.get(0)();
  await until(() => open.includes(92));
  for (const n of [2, 3, 91, 92]) answers.get(n)();
  for (const answer of await Promise.all([...running, ...waiting])) assert.equal(answer.isError, undefined, answer.text);
  assert.ok(!open.includes(90), "the stopped one never ran");
  // Every place is free again: one that failed gave its own back.
  assert.equal((await codemode.call({ script: "throw new Error('no');" }, { signal: new AbortController().signal, nested })).isError, true);
  const again = Array.from({ length: SCRIPTS_PARALLEL }, (_, n) => start(n + 100));
  await until(() => again.every((_, n) => open.includes(n + 100)));
  for (let n = 100; n < 100 + SCRIPTS_PARALLEL; n++) answers.get(n)();
  await Promise.all(again);
});

test("a script tests for a tool with typeof: a name the run has no tool by reads \"undefined\"", async () => {
  const nested = { call: async () => ({ text: "ran", fresh: true }), memo: async (_key, value) => value };
  const [, , codemode] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const script = "return [typeof tools.missing, typeof tools['no-such-tool'], typeof tools?.missing, typeof tools.write_file, `${typeof tools.missing}`, 'typeof tools.missing', typeof tools.missing === 'undefined' ? 'absent' : 'there', 'missing' in tools, 'write_file' in tools];";
  const answer = await codemode.call({ script }, { signal: new AbortController().signal, nested });
  assert.equal(answer.isError, undefined, answer.text);
  assert.deepEqual(answer.structured, ["undefined", "undefined", "undefined", "function", "undefined", "typeof tools.missing", "absent", false, true], answer.text);
  // Nothing around the script can be shadowed by it: its own `Object`, `Proxy` or `undefined` change no answer.
  const shadowed = await codemode.call({ script: "const Object = {};\nlet Proxy, Reflect;\nlet undefined = 'set';\nreturn [typeof tools.write_file, typeof tools.missing];" }, { signal: new AbortController().signal, nested });
  assert.equal(shadowed.isError, undefined, shadowed.text);
  assert.deepEqual(shadowed.structured, ["function", "undefined"], shadowed.text);
});

test("calling a tool the run doesn't have fails with an error that names it and lists the run's tools; nothing is called", async () => {
  const calls = [];
  const nested = { call: async (name) => (calls.push(name), { text: "ran", fresh: true }), memo: async (_key, value) => value };
  const [, , codemode] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  for (const called of ["return await tools.missing({});", "const one = tools.missing;\nreturn await one({});", "if (typeof tools.missing !== 'function') throw new Error('no missing tool');"]) {
    const refused = await codemode.call({ script: called }, { signal: new AbortController().signal, nested });
    assert.equal(refused.isError, true, refused.text);
    assert.match(refused.text, /The script read tools\.missing, which this run doesn't have\. Its tools are: write_file, web_search, send_email, read_file\./, called);
  }
  assert.deepEqual(calls, [], "nothing was called");
  // A failure that is no TypeError and names no name it read keeps its own words alone.
  const other = await codemode.call({ script: "typeof tools.missing;\nthrow new Error('out of paper');" }, { signal: new AbortController().signal, nested });
  assert.match(other.text, /The script failed: out of paper$/, other.text);
});

test("a script reads a nested call's value: its structured value, else its one text part parsed when that is a JSON object or array, else its text", async () => {
  // As Composio answers through MCP: one text part holding a JSON object.
  const answers = {
    write_file: { text: JSON.stringify({ default_branch: "main", stars: 0 }) },
    web_search: { text: '[{"url":"https://example.test"}]' },
    send_email: { text: "sent", structured: { id: "m-1" } },
    read_file: { text: '"just a string"' },
  };
  const nested = { call: async (name) => ({ ...answers[name], fresh: true }), memo: async (_key, value) => value };
  const [, , codemode] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const script = "const r = await tools.write_file({});\nconst s = await tools.web_search({});\nconst m = await tools.send_email({});\nconst f = await tools.read_file({});\nreturn [`${r.default_branch} branch, ${r.stars} stars`, s[0].url, m.id, f, typeof (await tools.write_file({}))];";
  const answer = await codemode.call({ script }, { signal: new AbortController().signal, nested });
  assert.equal(answer.isError, undefined, answer.text);
  assert.deepEqual(answer.structured, ["main branch, 0 stars", "https://example.test", "m-1", '"just a string"', "object"], answer.text);
  const [, call] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const direct = await call.call({ name: "write_file", args: {} }, { signal: new AbortController().signal, nested });
  assert.equal(direct.text, answers.write_file.text, "the text the model reads is the call's text, unchanged");
});

test("a script stopped by a parked call lists each earlier call's result as the script read it: unescaped JSON where it parsed, a quoted string where not", async () => {
  // The run again after the person's answer (its start's memo is the first run's): the recorded calls answer from their
  // records, and the first call that runs now (send_email) ends the script with every call before it listed.
  const answers = {
    write_file: { text: JSON.stringify({ default_branch: "main", stars: 0 }) },
    web_search: { text: "plain words" },
    read_file: { text: "sent", structured: { id: "m-1" } },
  };
  const first = { startedAt: 1, seed: 2, nonce: "the-first-run", tools: TOOLS.map((one) => [one.name, one.name]) };
  const nested = { call: async (name) => (name === "send_email" ? { text: "mailed", fresh: true } : { ...answers[name], fresh: false }), memo: async () => first };
  const [, , codemode] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const script = "const r = await tools.write_file({});\nawait tools.web_search({});\nawait tools.read_file({});\nawait tools.send_email({});\nreturn r.stars;";
  const answer = await codemode.call({ script }, { signal: new AbortController().signal, nested });
  assert.match(answer.text, /^The script was stopped/, answer.text);
  const lines = answer.text.split("\n").filter((line) => /^\d+\. /.test(line));
  assert.deepEqual(lines, [
    `1. write_file completed: {"default_branch":"main","stars":0}. Its effect is done; it was not run again.`,
    `2. web_search completed: "plain words". Its effect is done; it was not run again.`,
    `3. read_file completed: {"id":"m-1"}. Its effect is done; it was not run again.`,
    `4. send_email completed: "mailed". Its effect is done; it was not run again.`,
  ], answer.text);
});

test("a stopped script lists each call's whole value, a long one too: the model reads it nowhere else", async () => {
  // QA: an HN item of about 9 KB, answered by the call a person approved, reached the model cut at 2,000 characters, so
  // the title (late in the JSON) never did. The answer's own bound is the host's, on the whole answer (boundResult).
  const item = { kids: Array.from({ length: 60 }, (_, i) => ({ id: i, text: `comment ${i} `.repeat(15) })), title: "My YC app: Dropbox - Throw away your USB drive" };
  const user = { about: "Bug fixer.", karma: 157316, notes: "x".repeat(3_000) };
  assert.ok(JSON.stringify(item).length > 8_000);
  const first = { startedAt: 1, seed: 2, nonce: "the-first-run", tools: TOOLS.map((one) => [one.name, one.name]) };
  const nested = { call: async (name) => (name === "send_email" ? { text: JSON.stringify(item), fresh: true } : { text: JSON.stringify(user), fresh: false }), memo: async () => first };
  const [, , codemode] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const answer = await codemode.call({ script: "await tools.read_file({});\nreturn await tools.send_email({});" }, { signal: new AbortController().signal, nested });
  const lines = answer.text.split("\n").filter((line) => /^\d+\. /.test(line));
  assert.equal(lines[0], `1. read_file completed: ${JSON.stringify(user)}. Its effect is done; it was not run again.`);
  assert.equal(lines[1], `2. send_email completed: ${JSON.stringify(item)}. Its effect is done; it was not run again.`);
});

test("a stopped script lists a call's string value as the script read it: its structured string, never its fuller text", async () => {
  // A nested call that showed text('note') and returned 'saved': text "note\nsaved", value "saved".
  const first = { startedAt: 1, seed: 2, nonce: "the-first-run", tools: TOOLS.map((one) => [one.name, one.name]) };
  const nested = { call: async (name) => (name === "send_email" ? { text: "mailed", fresh: true } : { text: "note\nsaved", structured: "saved", fresh: false }), memo: async () => first };
  const [, , codemode] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const answer = await codemode.call({ script: "const said = await tools.write_file({});\nawait tools.send_email({});\nreturn said;" }, { signal: new AbortController().signal, nested });
  const lines = answer.text.split("\n").filter((line) => /^\d+\. /.test(line));
  assert.equal(lines[0], `1. write_file completed: "saved". Its effect is done; it was not run again.`, answer.text);
});

test("a script reads a nested call's image with its pixels: image(...) shows it, a returned one is the answer's image, and no text carries its data", async () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  // As a computer tool answers a screenshot: its value with the image's data left out, the data in its images.
  const shot = { text: "A screenshot, 1280x800.", images: [{ data: PNG, mimeType: "image/png" }], structured: { type: "image", mimeType: "image/png", width: 1280, height: 800 } };
  const nested = { call: async () => ({ ...shot, fresh: true }), memo: async (_key, value) => value };
  const [, , codemode] = metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const run = (script) => codemode.call({ script }, { signal: new AbortController().signal, nested });
  const shown = await run("const shot = await tools.web_search({});\nimage(shot);\nreturn { width: shot.width, data: typeof shot.data };");
  assert.equal(shown.isError, undefined, shown.text);
  assert.deepEqual(shown.structured, { width: 1280, data: "string" }, shown.text);
  assert.deepEqual(shown.images, [{ data: PNG, mimeType: "image/png" }], "image(shot) shows the screenshot's pixels");
  const returned = await run("return await tools.web_search({});");
  assert.deepEqual(returned.images, [{ data: PNG, mimeType: "image/png" }], "a returned screenshot is the answer's image");
  assert.deepEqual(returned.structured, shot.structured, "the value keeps its image's place, without its data");
  for (const answer of [shown, returned]) assert.ok(!answer.text.includes(PNG), `no text carries the image's data: ${answer.text}`);
  // Stopped after it, the screenshot's line names the image, never its data.
  const first = { startedAt: 1, seed: 2, nonce: "the-first-run", tools: TOOLS.map((one) => [one.name, one.name]) };
  const again = { call: async (name) => (name === "send_email" ? { text: "mailed", fresh: true } : { ...shot, fresh: false }), memo: async () => first };
  const stopped = await codemode.call({ script: "await tools.web_search({});\nawait tools.send_email({});" }, { signal: new AbortController().signal, nested: again });
  assert.match(stopped.text, /1\. web_search completed: \{"type":"image","mimeType":"image\/png","width":1280,"height":800\}\./, stopped.text);
  assert.ok(!stopped.text.includes(PNG), stopped.text);
});

/** A pi run of `script` over the suite's tools, its gate `gate(call)`: what each suite tool ran, and the last tool result. */
async function gatedRun(t, script, gate) {
  const opened = await stores({ runners: 1 });
  const { server, runners: [store] } = opened;
  await queue(server, "run-1");
  const { tools, ran } = suiteTools();
  const requests = [];
  const spec = piAdapterSpec({ script, tools: { ...tools, ...fillerTools() }, hooks: quiet }, { requests });
  const loop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), gate }));
  const runner = startRunner({ store, createLoop: loop, name: "runner-a", ...TIMING });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  await until(async () => {
    const now = await server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended", 30_000);
  return { ran, said: lastResult(requests) };
}

/** The text of the newest tool result the provider got. */
function lastResult(requests) {
  const results = requests.flatMap((body) => (body.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : []))).filter((part) => part.type === "tool_result");
  const content = results.at(-1)?.content;
  return { text: typeof content === "string" ? content : (content ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""), isError: results.at(-1)?.is_error === true };
}

const denyEffect = (call) => (call.tool === "effect" ? "deny" : "allow");

test("tools_call is held to the setting of the tool it calls: effect set to deny refuses the call in the gate's words, and it never runs", async (t) => {
  const { ran, said } = await gatedRun(t, [{ call: TOOLS_CALL, args: { name: "effect", args: {} } }, { say: "done" }], denyEffect);
  assert.equal(ran.effect, 0, "effect never ran");
  assert.equal(said.isError, true);
  assert.equal(said.text, deniedText("effect", undefined, "server", "no"), "refused in the gate's words for effect");
});

test("a codemode script's call of a tool set to deny ends the script in the gate's words: the calls before it ran, none after it", async (t) => {
  const script = "await tools.read({}); await tools.effect({}); await tools.read({}); return 'all done';";
  const { ran, said } = await gatedRun(t, [{ call: CODEMODE, args: { script } }, { say: "done" }], denyEffect);
  assert.deepEqual([ran.read, ran.effect], [1, 0], `read ran once, effect never: ${JSON.stringify(ran)}`);
  assert.equal(said.isError, true);
  assert.ok(said.text.startsWith(deniedText("effect", undefined, "server", "no")), said.text);
  assert.match(said.text, /The script stopped at this refused call, and nothing after it ran\./);
  assert.match(said.text, /1\. read completed/);
  assert.doesNotMatch(said.text, /all done/);
});

/** Each paid runner.request in run-1's records (its model "paid:<name>"), every session read. */
async function paidRequestsOf(store) {
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    const out = [];
    for (const key of await sessions.keys()) {
      for (const record of await sessions.read(key)) if (record.kind === "runner.request" && String(record.data?.model ?? "").startsWith("paid:")) out.push(record.data);
    }
    return out;
  } finally {
    await harness.close(ctx);
  }
}

/** The harnesses a paid call through the three is booked on, each its suite subject's spec (Codex: its codemode takes
 *  Python alone, beside its own code mode, so none of these JavaScript scripts).
 *  `afterTurn`: the subject's model requests come in its script's order, so the request after the call is asked with
 *  the call's spend (claude-agent's stand-in CLI times its own requests: only its booking is read). */
const HARNESSES = [
  { name: "pi", specOf: piAdapterSpec, codemode: true, discovery: true, afterTurn: true },
  { name: "claude-agent", specOf: claudeAgentSpec, codemode: true, discovery: false, afterTurn: false },
  { name: "opencode", specOf: openCodeSpec, codemode: true, discovery: true, afterTurn: true },
  { name: "codex", specOf: codexSpec, codemode: false, discovery: true, afterTurn: true },
];

/** An uncapped `harness` run of `script` whose tool `search` makes one paid Parallel search answered 200: the spend each
 *  model request was asked with, how many searches were sent, and the paid requests on the run's records. */
async function paidRun(t, script, harness = HARNESSES[0]) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-meta-paid-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Paid" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  let sent = 0;
  const search = { name: "search", replaySafe: false, run: async () => `searched (${(await paidRequest(parallelSearchFee(10), async () => (sent++, { billed: true }))).kind})` };
  const asked = [];
  const spec = harness.specOf({ script, tools: { search, ...fillerTools() }, hooks: quiet });
  const loop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), runCap: { capUsd: () => undefined, modelOf: () => undefined, judged: (request) => void asked.push(request.spentUsd) } }), { restartLimit: MAX_RESTARTS });
  runner = startRunner({ store, createLoop: loop, name: "runner-a", ...TIMING });
  await until(async () => {
    const row = await server.runs.get("run-1");
    return row.state === "ended" && row.runner === null && row;
  }, "the run ended", 30_000);
  return { asked, sent, requests: await paidRequestsOf(store) };
}

for (const harness of HARNESSES) {
  if (harness.discovery) test(`${harness.name}: a paid call made through tools_call books once, under its own nested call id, as the model's direct call books`, async (t) => {
    const { asked, sent, requests } = await paidRun(t, [{ call: TOOLS_CALL, args: { name: "search", args: {} } }, { say: "done" }], harness);
    assert.equal(sent, 1, "sent once");
    assert.equal(requests.length, 1, `one paid request on the run's records: ${JSON.stringify(requests)}`);
    assert.match(requests[0].call, /\/call$/, `booked under the nested call's id: ${requests[0].call}`);
    if (harness.afterTurn) assert.ok(Math.abs(asked.at(-1) - 0.001) < 1e-12, `the next request is asked with its $0.001: ${JSON.stringify(asked)}`);
  });

  if (!harness.codemode) continue;
  test(`${harness.name}: a codemode script's two paid calls book once each, each under its own nested call id: the run's spend is both`, async (t) => {
    const { asked, sent, requests } = await paidRun(t, [{ call: CODEMODE, args: { script: "await tools.search({}); await tools.search({}); return 'two';" } }, { say: "done" }], harness);
    assert.equal(sent, 2, "each call sent once");
    assert.equal(requests.length, 2, `two paid requests: ${JSON.stringify(requests)}`);
    const ids = requests.map((request) => request.call);
    assert.ok(ids.every((id) => /\/s\d+$/.test(id)) && new Set(ids).size === 2, `each under its own nested id: ${JSON.stringify(ids)}`);
    if (harness.afterTurn) assert.ok(Math.abs(asked.at(-1) - 0.002) < 1e-12, `the next request is asked with both: ${JSON.stringify(asked)}`);
  });
}

test("under a cap with room for one paid search, a script's second search is refused unsent and the run parks: the cap never overspends", async (t) => {
  const capUsd = 0.0015;
  const FREE = { id: "claude-sonnet-5-5", api: "anthropic-messages", price: { input: 0, output: 0 }, outputCeiling: 8_192 };
  let sent = 0;
  const said = [];
  const script = [{ call: CODEMODE, args: { script: "const a = await tools.pay({}); const b = await tools.pay({}); return [a, b];" } }, { say: "done" }];
  const specOf = (requests) => async (claim, run) => {
    const pay = {
      name: "pay",
      replaySafe: false,
      run: async () => {
        try {
          const text = `searched (${(await paidRequest(parallelSearchFee(10), async () => (sent++, { billed: true }))).kind})`;
          said.push(text);
          return text;
        } catch (error) {
          said.push(String(error?.message ?? error));
          return String(error?.message ?? error);
        }
      },
    };
    return piAdapterSpec({ script, tools: { pay, ...fillerTools() }, hooks: quiet }, { fetch: scriptedOrigin(script, requests) })(claim, run);
  };
  const runCap = { capUsd, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
  const { row } = await capRun(t, { script, specOf, cap: runCap, runCap: { capUsd: () => capUsd, modelOf: () => FREE } });
  assert.equal(sent, 1, `only the first search was sent: ${JSON.stringify(said)}`);
  assert.match(said[1] ?? "", /could cost up to \$0\.001/, `the second was refused in the cap's words: ${JSON.stringify(said)}`);
  assert.equal(row.state, "parked", `the run parked on the refused call: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** A `harness` run of `script` over `tools` (each `{name, replaySafe, run, structured?, images?}`), uncapped, ended: what
 *  the model said, in order, and the requests pi's provider got (pi only, `requests`). `native`: pi-native tools. */
async function metaRun(t, harness, script, own, { native, gate } = {}) {
  const tools = { ...own, ...fillerTools() };
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { journalRecords, messagesOf } = await import("../dist/runner/journal-reader.js");
  const opened = await stores({ runners: 1 });
  const { server, runners: [store] } = opened;
  await queue(server, "run-1");
  const requests = [];
  const spec = harness.name === "pi" ? piAdapterSpec({ script, tools, hooks: quiet }, { requests, ...(native ? { native } : {}) }) : harness.specOf({ script, tools, hooks: quiet });
  const gated = gate ? async (claim, run) => ({ ...(await spec(claim, run)), gate }) : spec;
  const runner = startRunner({ store, createLoop: createAdapterLoop(gated, { restartLimit: MAX_RESTARTS }), name: "runner-a", ...TIMING });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  const row = await until(async () => {
    const now = await server.runs.get("run-1");
    return (now.state === "ended" || now.state === "failed") && now.runner === null && now;
  }, "the run ended", 30_000);
  const { entries } = await journalRecords(server.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  return { row, said: messagesOf(entries).filter((message) => message.role === "model").map((message) => message.text), requests, server };
}

for (const harness of HARNESSES.filter((one) => one.codemode)) {
  test(`${harness.name}: a codemode script that stops at a call set to deny reads Refused on the timeline, as that call does, never as a script that ran and failed`, async (t) => {
    const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
    const { runTimeline } = await import("../dist/store-reads/journal.js");
    const ran = { add: 0, block: 0 };
    const add = { name: "add", replaySafe: false, run: async () => (ran.add++, "5") };
    const block = { name: "block", replaySafe: false, run: async () => (ran.block++, "blocked ran") };
    const gate = (call) => (call.tool === "block" ? "deny" : "allow");
    const script = "await tools.add({}); await tools.block({}); await tools.add({}); return 'all done';";
    const { row, server } = await metaRun(t, harness, [{ call: CODEMODE, args: { script } }, { say: "done" }], { add, block }, { gate });
    assert.equal(row.state, "ended", JSON.stringify(row));
    assert.deepEqual(ran, { add: 1, block: 0 }, "add ran once, block never");
    const rows = (await runTimeline(server, "run-1", ctx)).filter((one) => one.kind === "tool_result");
    const shown = JSON.stringify(rows.map((one) => [one.tool_name, one.tool_status, one.refused ?? null, one.summary]));
    const script_ = rows.find((one) => one.tool_name === CODEMODE);
    const blocked = rows.find((one) => one.tool_name === "block");
    assert.ok(script_ && blocked, `the script and its refused call each have a result row: ${shown}`);
    assert.equal(blocked.refused, true, `the refused call reads refused: ${shown}`);
    assert.equal(script_.refused, true, `the script that stopped at it reads refused too: ${shown}`);
    assert.match(script_.summary, /^Refused/, `its summary says refused, never "failed": ${shown}`);
    assert.equal(rows.find((one) => one.tool_name === "add")?.refused, undefined, `the call that ran before it is no refusal: ${shown}`);
  });
}

for (const harness of HARNESSES) {
  test(`${harness.name}: tools_call${harness.codemode ? " and a codemode script each leave" : " leaves"} a row of their own on the timeline, the calls they made after it`, async (t) => {
    const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
    const { runTimeline } = await import("../dist/store-reads/journal.js");
    const add = { name: "add", replaySafe: false, run: async () => "5" };
    // One run each: a scripted CLI stand-in makes its script's first call alone.
    // (Claude Code defers MCP tools itself, so it is never offered tools_call.)
    const runs = [...(harness.discovery ? [[TOOLS_CALL, { name: "add", args: {} }]] : []), ...(harness.codemode ? [[CODEMODE, { script: "await tools.add({}); await tools.add({}); return 'two';" }]] : [])];
    for (const [name, args] of runs) {
      const { row, server } = await metaRun(t, harness, [{ call: name, args }, { say: "done" }], { add });
      assert.equal(row.state, "ended", JSON.stringify(row));
      const rows = (await runTimeline(server, "run-1", ctx)).filter((one) => one.kind === "tool_use" || one.kind === "tool_result");
      const shown = JSON.stringify(rows.map((one) => [one.kind, one.tool_name, one.tool_use_id, one.summary]));
      const [call, ...more] = rows.filter((one) => one.kind === "tool_use" && one.tool_name === name);
      assert.ok(call, `${name} has its own row: ${shown}`);
      assert.equal(more.length, 0, `once: ${shown}`);
      assert.ok(rows.some((one) => one.kind === "tool_result" && one.tool_use_id === call.tool_use_id && one.tool_status === "success"), `${name}'s result row: ${shown}`);
      // Where the harness shows the nested calls (a CLI's record keeps each as its own tool's), each reads after the row
      // of the call that made it.
      for (const nested of rows.filter((one) => one.kind === "tool_use" && one.tool_name === "add")) {
        assert.ok(nested.tool_use_id.startsWith(`${call.tool_use_id}/`) && rows.indexOf(call) < rows.indexOf(nested), `${nested.tool_use_id} reads after its call's row: ${shown}`);
      }
    }
  });
}

for (const harness of HARNESSES.filter((one) => one.codemode)) {
  test(`${harness.name}: a codemode script's call answers the tool's value, not its text`, async (t) => {
    const shot = { name: "shot", replaySafe: true, structured: { n: 7, kind: "shot" }, run: async () => "a shot, as text" };
    const script = [{ call: CODEMODE, args: { script: "const v = await tools.shot({}); return typeof v === 'object' && v !== null ? 'n=' + v.n : 'text:' + v;" } }, { sayLastResult: true }];
    const { row, said } = await metaRun(t, harness, script, { shot });
    assert.equal(row.state, "ended", JSON.stringify(row));
    assert.match(said.join("\n"), /n=7/, `the script read the tool's value: ${JSON.stringify(said)}`);
  });
}

test("pi: a tool's image called through tools_call reaches the model, as a direct call's does", async (t) => {
  const shot = { name: "shot", replaySafe: true, images: [{ data: PNG, mimeType: "image/png" }], run: async () => "the screen" };
  const { row, requests } = await metaRun(t, HARNESSES[0], [{ call: TOOLS_CALL, args: { name: "shot", args: {} } }, { say: "done" }], { shot });
  assert.equal(row.state, "ended", JSON.stringify(row));
  const results = requests.flatMap((body) => (body.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : []))).filter((part) => part.type === "tool_result");
  const parts = Array.isArray(results.at(-1)?.content) ? results.at(-1).content : [];
  assert.ok(parts.some((part) => part.type === "image" && part.source?.data === PNG), `the image is in tools_call's result: ${JSON.stringify(parts).slice(0, 400)}`);
  assert.ok(parts.some((part) => part.type === "text" && part.text === "the screen"), "with its text");
});

test("pi: a pi-native tool of the run (as the subagent tool is) is found by tools_search and called by tools_call", async (t) => {
  const { defineTool } = await import("@earendil-works/pi-durable");
  let ran = 0;
  const helper = defineTool({
    name: "helper_tool",
    description: "A native helper that tallies the oranges in the basket.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => (ran++, { output: [{ type: "text", text: "helper ran" }] }),
  });
  const script = [{ call: TOOLS_SEARCH, args: { query: "tally oranges" } }, { call: TOOLS_CALL, args: { name: "helper_tool", args: {} } }, { sayLastResult: true }];
  const { tools } = suiteTools();
  const { row, said, requests } = await metaRun(t, HARNESSES[0], script, tools, { native: [helper] });
  assert.equal(row.state, "ended", JSON.stringify(row));
  const results = requests.flatMap((body) => (body.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : []))).filter((part) => part.type === "tool_result");
  const text = (part) => (typeof part?.content === "string" ? part.content : (part?.content ?? []).map((one) => one.text ?? "").join(""));
  assert.match(text(results[0]), /"name":\s*"helper_tool"/, `tools_search found the native tool: ${text(results[0])}`);
  assert.equal(ran, 1, "tools_call ran it once");
  assert.match(said.join("\n"), /helper ran/, `its answer is tools_call's: ${JSON.stringify(said)}`);
});

test("a run's catalog tools are deferred only past DEFER_CATALOG_OVER of them: the name decides, and the three are never counted", async () => {
  const { DEFER_CATALOG_OVER, defersCatalog } = await import("@parcha/agentrun-kernel");
  const mcp = (count) => Array.from({ length: count }, (_, index) => `mcp__probe__tool_${index}`);
  assert.equal(DEFER_CATALOG_OVER, 20);
  assert.equal(defersCatalog(["read", "write", "edit", "bash", "web_fetch"]), false, "built-ins only");
  assert.equal(defersCatalog(["read", ...mcp(1)]), false, "one MCP tool");
  assert.equal(defersCatalog(mcp(DEFER_CATALOG_OVER)), false, "exactly the threshold: not yet");
  assert.equal(defersCatalog(mcp(DEFER_CATALOG_OVER + 1)), true, "past it");
  assert.equal(defersCatalog([...mcp(DEFER_CATALOG_OVER - 3), "monid__apollo__people__match", "monid__apollo__organizations__enrich", "monid__faux__person__enrich", "monid__faux__tweets"]), true, "monid's endpoints count toward it");
  assert.equal(defersCatalog([...mcp(DEFER_CATALOG_OVER - 3), "monid_run", "monid_discover", "monid_inspect", "monid_x"]), false, "a name with monid's old single _ is no endpoint's");
  const many = Array.from({ length: 40 }, (_, index) => `tool_${index}`);
  assert.equal(defersCatalog(many), false, "built-in tools never defer, however many");
});

/** A pi run's first model request's tool names, for `tools` (the session's, `{name, replaySafe, run}`) under `gate`, and what ran. */
async function listedRun(t, script, tools, gate = Object.assign(() => "allow", { permission: async () => "allow" })) {
  const opened = await stores({ runners: 1 });
  const { server, runners: [store] } = opened;
  await queue(server, "run-1");
  const requests = [];
  const spec = piAdapterSpec({ script, tools, hooks: quiet }, { requests });
  const loop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), gate }), { restartLimit: MAX_RESTARTS });
  const runner = startRunner({ store, createLoop: loop, name: "runner-a", ...TIMING });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  await until(async () => {
    const now = await server.runs.get("run-1");
    return (now.state === "ended" || now.state === "failed") && now.runner === null && now;
  }, "the run ended", 30_000);
  const offered = (body) => (body?.tools ?? []).map((tool) => tool.name).sort();
  return { offered: offered(requests[0]), requests, result: lastResult(requests) };
}

const catalog = (count, ran) => Object.fromEntries(Array.from({ length: count }, (_, index) => {
  const name = `mcp__probe__tool_${index}`;
  return [name, { name, replaySafe: true, ask: false, description: `Probe ${index}: ${index === 3 ? "weigh the oranges" : "does nothing in particular"}.`, run: async () => (ran?.push(name), `${name} ran`) }];
}));

test("a run with a few catalog tools lists every tool and offers no tools_search or tools_call", async (t) => {
  const { offered } = await listedRun(t, [{ say: "done" }], { read: { name: "read", replaySafe: true, run: async () => "r" }, ...catalog(3) });
  assert.deepEqual(offered, ["codemode", "mcp__probe__tool_0", "mcp__probe__tool_1", "mcp__probe__tool_2", "read"], "all listed; codemode as always");
});

test("a run over the threshold does not list its catalog tools: tools_search finds one, tools_call runs it as that tool, and a gate's deny of it refuses it", async (t) => {
  const ran = [];
  const tools = { read: { name: "read", replaySafe: true, run: async () => "r" }, ...catalog(25, ran) };
  const script = [{ call: TOOLS_SEARCH, args: { query: "weigh oranges" } }, { call: TOOLS_CALL, args: { name: "mcp__probe__tool_3", args: {} } }, { sayLastResult: true }];
  const { offered, result } = await listedRun(t, script, tools);
  assert.deepEqual(offered, [CODEMODE, "read", TOOLS_CALL, TOOLS_SEARCH].sort(), "the catalog tools are not listed; the built-in is, with search, call and codemode");
  assert.deepEqual(ran, ["mcp__probe__tool_3"], "tools_call ran the tool search found, once");
  assert.match(result.text, /mcp__probe__tool_3 ran/);
  const denied = [];
  const gate = Object.assign((call) => (call.tool === "mcp__probe__tool_3" ? { deny: "no catalog tool 3" } : "allow"), { permission: async () => "allow" });
  const refused = await listedRun(t, script, { read: tools.read, ...catalog(25, denied) }, gate);
  assert.deepEqual(denied, [], "asked about as the inner tool, a deny refused it: it never ran");
  assert.match(refused.result.text, /no catalog tool 3/);
});

test("a tool whose setting is deny is never found by tools_search", async (t) => {
  const tools = { read: { name: "read", replaySafe: true, run: async () => "r" }, ...catalog(25) };
  const gate = Object.assign(() => "allow", { permission: async (name) => (name === "mcp__probe__tool_3" ? "deny" : "allow") });
  const { result } = await listedRun(t, [{ call: TOOLS_SEARCH, args: { query: "probe", limit: 25 } }, { sayLastResult: true }], tools, gate);
  assert.doesNotMatch(result.text, /tool_3\b/, "the denied tool is not among the matches");
  assert.match(result.text, /mcp__probe__tool_4/, "the others are");
});

test("codemode, tools_search and tools_call each have a setting: allow unless an owner sets deny, and a denied one is not offered at all", async (t) => {
  const tools = { read: { name: "read", replaySafe: true, run: async () => "r" }, ...catalog(25) };
  const without = (denied) => Object.assign(() => "allow", { permission: async (name) => (name === denied ? "deny" : "allow") });
  assert.deepEqual((await listedRun(t, [{ say: "done" }], tools, without(CODEMODE))).offered, ["read", TOOLS_CALL, TOOLS_SEARCH].sort());
  // With either helper denied the model could not both find and run what was hidden, so nothing is hidden: every catalog
  // tool is listed and neither helper is offered (denying a helper never takes an allowed tool out of reach).
  const all = [CODEMODE, ...Object.keys(tools)].sort();
  assert.deepEqual((await listedRun(t, [{ say: "done" }], tools, without(TOOLS_SEARCH))).offered, all);
  assert.deepEqual((await listedRun(t, [{ say: "done" }], tools, without(TOOLS_CALL))).offered, all);
});

test("the gate: each of the three allows unless its own setting is deny, then a call to it is refused in the gate's words", async () => {
  const gate = (settings, where) => runnerGate({ settings, harness: "pi", ...where });
  for (const name of [CODEMODE, TOOLS_SEARCH, TOOLS_CALL]) {
    assert.equal(await verdictOf(gate({}), name), "allow", `${name}: allow by default`);
    assert.equal(await verdictOf(gate({ [name]: { permission: "allow" } }), name), "allow");
    const denied = gate({ [name]: { permission: "deny" } });
    assert.equal(await denied.policy(name), "deny", `${name}: its setting is read`);
    assert.match(await verdictOf(denied, name), /denied|not run|refused|deny/i, `${name}: a call is refused`);
    const others = [CODEMODE, TOOLS_SEARCH, TOOLS_CALL].filter((one) => one !== name);
    for (const other of others) assert.equal(await verdictOf(denied, other), "allow", `${name}'s setting does not hold ${other}`);
  }
});

test("tools_search, tools_call and codemode are tool-settings keys: allow or deny, never ask", async () => {
  const { settingsIssues } = await import("../dist/tool-plane.js");
  for (const name of [CODEMODE, TOOLS_SEARCH, TOOLS_CALL]) {
    assert.deepEqual(settingsIssues({ [name]: { permission: "deny" } }), [], `${name}: deny is a setting`);
    assert.deepEqual(settingsIssues({ [name]: { permission: "allow" } }), []);
    assert.equal(settingsIssues({ [name]: { permission: "ask" } }).length, 1, `${name}: ask is not offered`);
  }
});

for (const harness of HARNESSES.filter((one) => one.discovery)) {
  test(`${harness.name}: a catalog tool of a deferred run is not listed to the model, and tools_call runs it by name`, async (t) => {
    const { row, said } = await metaRun(t, harness, [{ call: TOOLS_CALL, args: { name: "mcp__idle__tool_0", args: {} } }, { sayLastResult: true }], {});
    assert.equal(row.state, "ended", JSON.stringify(row));
    assert.match(said.join("\n"), /idle/, `the deferred tool ran: ${JSON.stringify(said)}`);
  });
}

// ---- the follow-ups of a live walk: one verdict on every harness, the three in the server's tool list, one name a script may call ----

/** What claude-agent's adapter was opened with, for `tools` under `gate`: the host's verdict on deferring the catalog.
 *  `facts`: the spec's in place of claude-agent's own (cli-run-spec.ts hands one with no tool search of its own for a
 *  run on a model the route translates). `offered`, given, gets the names of the tools the session was handed unmarked (not `deferred`). */
async function claudeVerdict(t, tools, gate, { facts: given, offered } = {}) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  const seen = [];
  const base = claudeAgentSpec({ script: [{ call: "read", args: {} }, { say: "done" }], tools, hooks: quiet });
  const loop = createAdapterLoop(async (claim, run) => {
    const spec = await base(claim, run);
    return { ...spec, ...(given ? { facts: given } : {}), gate, adapter: { ...spec.adapter, open: (session, io) => (seen.push(session.deferCatalog), offered?.push(...session.tools.filter((tool) => !tool.deferred).map((tool) => tool.name)), spec.adapter.open(session, io)) } };
  }, { restartLimit: MAX_RESTARTS });
  const runner = startRunner({ store, createLoop: loop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  await until(async () => {
    const now = await server.runs.get("run-1");
    return (now.state === "ended" || now.state === "failed") && now.runner === null && now;
  }, "the run ended", 30_000);
  return seen;
}

test("claude-agent: its own tool search follows the one verdict (over the threshold, both helpers allowed); either helper set to deny lists every tool", async (t) => {
  const tools = { read: { name: "read", replaySafe: true, run: async () => "r" }, ...catalog(21) };
  const settingOf = (denied) => Object.assign(() => "allow", { permission: async (name) => (name === denied ? "deny" : "allow") });
  assert.deepEqual(await claudeVerdict(t, tools, settingOf(undefined)), [true], "21 catalog tools, nothing denied: deferred");
  assert.deepEqual(await claudeVerdict(t, tools, settingOf(TOOLS_SEARCH)), [false], "tools_search set to deny: every tool listed, its own search off");
  assert.deepEqual(await claudeVerdict(t, tools, settingOf(TOOLS_CALL)), [false], "tools_call set to deny: the same");
  assert.deepEqual(await claudeVerdict(t, { read: tools.read, ...catalog(3) }, settingOf(undefined)), [false], "a few catalog tools: nothing deferred");
});

test("claude-agent on a model the route translates (facts with no tool search of its own): its own search stays off and the host's tools_search and tools_call are offered, over the threshold as under it", async (t) => {
  const { ownToolSearch: _own, ...routedFacts } = claudeFacts;
  const tools = { read: { name: "read", replaySafe: true, run: async () => "r" }, ...catalog(21) };
  const allow = Object.assign(() => "allow", { permission: async () => "allow" });
  const offered = [];
  assert.deepEqual(await claudeVerdict(t, tools, allow, { facts: routedFacts, offered }), [false], "21 catalog tools: deferred by the host, never by the CLI's own search");
  assert.ok(offered.includes(TOOLS_SEARCH) && offered.includes(TOOLS_CALL), `the host's helpers are offered: ${offered.join(", ")}`);
  assert.ok(!offered.some((name) => name.startsWith("mcp__") && name !== "read"), `the host marks the catalog's tools deferred: ${offered.join(", ")}`);
  assert.deepEqual(await claudeVerdict(t, tools, allow), [true], "with its own facts, its own search, as before");
});

test("capabilities.tools lists tools_search, tools_call and codemode: each with a line for people, allow or deny, allow by default, and no grant", async () => {
  const { toolsView } = await import("../dist/tools.js");
  const listed = toolsView({}, { tools_search: { permission: "deny" } });
  for (const name of [TOOLS_SEARCH, TOOLS_CALL, CODEMODE]) {
    const row = listed.find((one) => one.name === name);
    assert.ok(row, `${name} is listed`);
    assert.equal(typeof row.blurb, "string");
    assert.equal(row.meta, true, `${name} is no grant`);
    assert.deepEqual(row.permissions, ["allow", "deny"], `${name}: allow or deny, never ask`);
    assert.equal(row.default_permission, "allow");
    assert.equal(row.permission, name === TOOLS_SEARCH ? "deny" : "allow", `${name}: its setting is in force`);
  }
  const { BOUND_TOOLS } = await import("../dist/tools.js");
  assert.ok(![TOOLS_SEARCH, TOOLS_CALL, CODEMODE].some((name) => BOUND_TOOLS.includes(name)), "none is a tool an agent may name");
});

test("codemode's description on a run with no shell says a script is where the run computes, and names the file tools that reach the run's folder", () => {
  const described = (names) => metaTools({ tools: () => names.map((name) => tool(name, `The ${name} tool.`)), granted: async () => true, codemode: true, discovery: { search: false, call: false } }).find((one) => one.name === CODEMODE).description;
  const NO_SHELL = /This run has no shell, so this is where it runs code: reshape JSON and CSV, sum, count and group, work out dates and percentages, parse text, or call a tool once per item of a list and keep only what matters\./;
  // No computer: the file tools and no bash.
  const none = described(["read", "write", "edit", "web_search"]);
  assert.match(none, NO_SHELL, none);
  assert.match(none, /It reads and writes the run's folder through `tools\.read` and `tools\.write`, and has no timers or network of its own\./, none);
  assert.doesNotMatch(none, /files of its own/, none);
  // A shell among its tools: no word on running code here; the files the same.
  const shell = described(["bash", "read", "write"]);
  assert.doesNotMatch(shell, /no shell/, shell);
  assert.match(shell, /reads and writes the run's folder through `tools\.read` and `tools\.write`/, shell);
  // One file tool: only what it does.
  assert.match(described(["read", "web_search"]), /It reads the run's folder through `tools\.read`, and has no timers or network of its own\./);
  assert.match(described(["write"]), /It writes files in the run's folder through `tools\.write`, and has no timers or network of its own\./);
  // No file tool: no files at all.
  const bare = described(["web_search", "web_fetch"]);
  assert.match(bare, NO_SHELL, bare);
  assert.match(bare, /It has no timers, network or files of its own: only the tools\./, bare);
});

test("codemode's description names functions a script can call: the run's own tool names as `tools.<name>`, with the harness prefix said to be left off", async () => {
  const calls = [];
  const nested = { call: async (name, args, key) => (calls.push([name, key]), { text: "ran", fresh: true }), memo: async (_key, value) => value };
  const prefixed = TOOLS.map((one) => ({ ...one, name: `mcp__hn__${one.name}` }));
  const [, , codemode] = metaTools({ tools: () => prefixed, granted: async () => true, codemode: true, discovery: { search: true, call: true } });
  const named = [...codemode.description.matchAll(/`tools\.([A-Za-z0-9_]+)`/g)].map((one) => one[1]).filter((name) => name !== "<name>");
  assert.deepEqual(named, ["mcp__hn__write_file", "mcp__hn__web_search", "mcp__hn__send_email"], `its examples are the run's first tools: ${codemode.description}`);
  assert.match(codemode.description, /never by the name your own tool list may show for it with a harness's prefix \(`hands_`, `mcp__hands__`\)/);
  const answer = await codemode.call({ script: named.map((name) => `await tools.${name}({});`).join(" ") + " return 'ok';" }, { signal: new AbortController().signal, nested });
  assert.equal(answer.isError, undefined, answer.text);
  assert.deepEqual(calls.map(([name]) => name), prefixed.slice(0, 3).map((one) => one.name), "every name the description gave ran the tool it names");
});
